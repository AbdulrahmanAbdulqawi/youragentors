// open-pr end to end on real repositories: a local bare repository stands in
// for GitHub (the runner rewrites the GitHub URL to it), and GitHub's API is
// faked: a PullRequestApi that records what it was asked, and, for
// gitHubPullRequests itself, a fake fetch.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  branchName,
  describePlan,
  fixBranchName,
  gitHubPullRequests,
  OpenPrError,
  openPr,
  parseGitHubRemote,
  planOpenPr,
  type PullRequestApi,
  type Runner,
  runProgram,
} from "./open-pr.ts";
import { acceptOutsideFiles, readProposal } from "./proposals.ts";

const GITHUB_URL = "https://github.com/acme/shop.git";
const NOW = new Date("2026-11-18T11:30:00Z");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });
}

/** Every file under a folder with its bytes: any write shows up. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} ${readFileSync(full).toString("base64")}`);
    }
  };
  walk(root);
  return out.sort();
}

interface Opened {
  repo: string;
  base: string;
  head: string;
  title: string;
  body: string;
}

interface World {
  root: string;
  target: string;
  bare: string;
  proposal: string;
  base: string;
  /** Repositories the token was checked on, and pull requests opened, in order. */
  checked: string[];
  opened: Opened[];
  run: Runner;
  github: PullRequestApi;
}

/** A "GitHub" bare repository with main, a local clone whose origin is the GitHub URL, and a ready proposal folder. */
function makeWorld(options: { status?: string; origin?: string } = {}): World {
  const root = mkdtempSync(path.join(tmpdir(), "devcrew-open-pr-"));
  const bare = path.join(root, "github.git");
  const target = path.join(root, "target");
  const proposal = path.join(root, "proposal");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(target);
  git(target, "init", "-q", "-b", "main");
  writeFileSync(path.join(target, "app.js"), "const a = 1;\n");
  git(target, "add", "-A");
  git(target, "commit", "-q", "-m", "base");
  git(target, "push", "-q", bare, "main");
  const base = git(target, "rev-parse", "HEAD").trim();
  git(target, "remote", "add", "origin", options.origin ?? GITHUB_URL);

  // The proposal's patch, made the way implement makes it.
  writeFileSync(path.join(target, "app.js"), "const a = 2;\n");
  mkdirSync(path.join(target, "test"));
  writeFileSync(path.join(target, "test/app.test.js"), "test();\n");
  git(target, "add", "-A");
  const patch = git(target, "diff", "--cached", "--no-color", base);
  git(target, "reset", "-q", "--hard", base);

  mkdirSync(proposal);
  writeFileSync(path.join(proposal, "change.patch"), patch);
  writeFileSync(path.join(proposal, "handoff.md"), "# Handoff from the implementer\n\nRaised a to 2 and added a test.\n");
  writeFileSync(path.join(proposal, "review.md"), "# Review: `proposal (not applied)` into `main`\n\n**Nothing worth raising.**\n\nReviewed 2 files, `base000`..`5c4a7c4`.\n");
  writeFileSync(
    path.join(proposal, "spec.json"),
    JSON.stringify({ ticket: "t", goal: "Raise a to 2. Keep the rest.", files: ["app.js", "test/"], checks: [], forYou: ["a is 2 in the app"] }),
  );
  writeFileSync(
    path.join(proposal, "result.json"),
    JSON.stringify({
      status: options.status ?? "ready",
      headline: "Ready for you to look at: 2 files changed.",
      repoRoot: target,
      base: "main",
      baseCommit: base,
      edits: { files: ["app.js", "test/app.test.js"] },
      review: { change: { headCommit: "5c4a7c4f0000000000000000000000000000beef" } },
    }),
  );

  const checked: string[] = [];
  const opened: Opened[] = [];
  const github: PullRequestApi = {
    check: async (r) => void checked.push(`${r.owner}/${r.repo}`),
    openDraft: async (r, pr) => (opened.push({ repo: `${r.owner}/${r.repo}`, ...pr }), "https://github.com/acme/shop/pull/7"),
  };
  const run: Runner = async (program, args, opts) => runProgram(program, args.map((a) => (a === GITHUB_URL ? bare : a)), opts);
  return { root, target, bare, proposal, base, checked, opened, run, github };
}

test("a GitHub remote is parsed from https and ssh, and anything else is refused", () => {
  assert.deepEqual(parseGitHubRemote("https://github.com/acme/shop.git"), { owner: "acme", repo: "shop" });
  assert.deepEqual(parseGitHubRemote("git@github.com:acme/shop.git"), { owner: "acme", repo: "shop" });
  assert.deepEqual(parseGitHubRemote("https://github.com/acme/my.site"), { owner: "acme", repo: "my.site" });
  for (const url of ["https://gitlab.com/acme/shop.git", "/tmp/shop.git", "https://github.com/acme/../x", "https://github.com/acme/shop; rm -rf /"]) {
    assert.throws(() => parseGitHubRemote(url), OpenPrError, url);
  }
  assert.equal(branchName("Checkout charges the full price when the code is unknown!", NOW), "devcrew/checkout-charges-the-full-price-when-the-20261118-1130");
});

test("a ready proposal is pushed as a new branch and opened as a draft, after yes; the target is untouched", async () => {
  const w = makeWorld();
  try {
    const before = snapshot(w.target);
    const plan = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW });
    assert.equal(plan.branch, "devcrew/raise-a-to-2-keep-the-rest-20261118-1130");
    assert.deepEqual(plan.github, { owner: "acme", repo: "shop" });
    assert.equal(plan.title, "Raise a to 2.");
    assert.deepEqual(w.checked, ["acme/shop"], "the token is checked while planning, before any push");

    // The spec's own title wins over the cut goal.
    const specFile = path.join(w.proposal, "spec.json");
    const original = readFileSync(specFile, "utf8");
    writeFileSync(specFile, JSON.stringify({ ...JSON.parse(original), title: "Raise a to two" }));
    assert.equal((await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW })).title, "Raise a to two");
    writeFileSync(specFile, original);
    assert.equal(plan.remoteBaseCommit, w.base);

    let asked = "";
    const opened = await openPr(plan, { run: w.run, github: w.github, confirm: async (q) => ((asked = q), true) });
    assert.match(asked, /DRAFT pull request; DevCrew never merges it/);
    assert.match(asked, /Type yes/);
    assert.equal(opened!.url, "https://github.com/acme/shop/pull/7");

    // On "GitHub": main is where it was, and the new branch is base + exactly the patch.
    assert.equal(git(w.bare, "rev-parse", "main").trim(), w.base, "main is not touched");
    assert.equal(git(w.bare, "rev-parse", plan.branch).trim(), opened!.commit);
    assert.equal(git(w.bare, "rev-parse", `${plan.branch}^`).trim(), w.base, "one commit on top of the base");
    assert.equal(git(w.bare, "show", `${plan.branch}:app.js`), "const a = 2;\n");
    assert.equal(git(w.bare, "show", `${plan.branch}:test/app.test.js`), "test();\n");

    // One pull request: into main from the new branch, with the description.
    assert.equal(w.opened.length, 1);
    const pr = w.opened[0]!;
    assert.deepEqual([pr.repo, pr.base, pr.head, pr.title], ["acme/shop", "main", plan.branch, "Raise a to 2."]);
    assert.match(pr.body, /Nothing here is merged/);
    assert.match(pr.body, /## Handoff from the implementer\n\nRaised a to 2/);
    assert.match(pr.body, /- \[ \] a is 2 in the app/);
    assert.ok(pr.body.includes(`\`base000\`..\`${opened!.commit.slice(0, 7)}\``), "the review names the pushed commit");
    assert.ok(!pr.body.includes("5c4a7c4"), "not the scratch commit the reviewers read");

    assert.deepEqual(snapshot(w.target), before, "the local target, .git included, is unchanged");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a fix for a devcrew/* pull request is a new -fix branch, a draft into that branch, which is never pushed to (decision D9)", async () => {
  assert.equal(fixBranchName("devcrew/raise-a-to-2-20261118-0900", NOW), "devcrew/raise-a-to-2-fix-20261118-1130");
  assert.equal(fixBranchName("devcrew/raise-a-to-2-fix-20261118-1000", NOW), "devcrew/raise-a-to-2-fix-20261118-1130", "a fix of a fix keeps the first words");
  // Cut at 36 characters, like branchName cuts a goal at 40, so "-fix-" and the time always fit.
  assert.equal(fixBranchName(`devcrew/${"long-words-".repeat(8)}20261118-0900`, NOW), "devcrew/long-words-long-words-long-words-lon-fix-20261118-1130");
  const w = makeWorld();
  try {
    // DevCrew's pull request branch on "GitHub", at the proposal's base.
    const prBranch = "devcrew/raise-a-20261118-0900";
    git(w.target, "push", "-q", w.bare, `main:refs/heads/${prBranch}`);
    const resultFile = path.join(w.proposal, "result.json");
    writeFileSync(resultFile, JSON.stringify({ ...JSON.parse(readFileSync(resultFile, "utf8")), base: prBranch }));

    const plan = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW });
    assert.equal(plan.fix, true);
    assert.equal(plan.baseBranch, prBranch);
    assert.equal(plan.branch, "devcrew/raise-a-fix-20261118-1130");
    assert.match(plan.body, /A fix for DevCrew's pull request on `devcrew\/raise-a-20261118-0900`\.\*\* It goes into that branch/);
    assert.match(describePlan(plan), /Into: +devcrew\/raise-a-20261118-0900, as a DRAFT pull request[\s\S]*A fix for DevCrew's pull request/);

    const opened = await openPr(plan, { run: w.run, github: w.github, confirm: async () => true });
    assert.equal(git(w.bare, "rev-parse", prBranch).trim(), w.base, "the pull request's own branch is not pushed to");
    assert.equal(git(w.bare, "rev-parse", `${plan.branch}^`).trim(), w.base, "the fix is one commit on top of it");
    assert.equal(git(w.bare, "rev-parse", plan.branch).trim(), opened!.commit);
    assert.deepEqual([w.opened[0]!.base, w.opened[0]!.head], [prBranch, plan.branch]);

    // A plain proposal on main is not a fix.
    writeFileSync(resultFile, JSON.stringify({ ...JSON.parse(readFileSync(resultFile, "utf8")), base: "main" }));
    rmSync(path.join(w.proposal, "pr.json"), { force: true });
    const plain = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW });
    assert.equal(plain.fix, false);
    assert.doesNotMatch(plain.body, /A fix for DevCrew's pull request/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("without yes nothing is pushed and no pull request is opened", async () => {
  const w = makeWorld();
  try {
    const plan = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW });
    assert.equal(await openPr(plan, { run: w.run, github: w.github, confirm: async () => false }), undefined);
    assert.equal(git(w.bare, "for-each-ref", "--format=%(refname)").trim(), "refs/heads/main");
    assert.equal(w.opened.length, 0);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("refused before anything is pushed: not ready, not GitHub, no token or a token that cannot see it, no such base branch, already a pull request, branch already there", async () => {
  const notReady = makeWorld({ status: "not ready" });
  const gitlab = makeWorld({ origin: "https://gitlab.com/acme/shop.git" });
  const w = makeWorld();
  try {
    await assert.rejects(planOpenPr(notReady.proposal, { run: notReady.run, github: notReady.github }), /"not ready", not ready.*Only a ready proposal/);
    await assert.rejects(planOpenPr(gitlab.proposal, { run: gitlab.run, github: gitlab.github }), /not a GitHub repository/);

    // No pull-request token (decision D13): refused while planning, with no request sent.
    const requests: string[] = [];
    const noToken = gitHubPullRequests({ apiUrl: "https://api.github.com", fetchImpl: async (url) => (requests.push(url), new Response("{}")) });
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: noToken, now: NOW }), /DEVCREW_GITHUB_PR_TOKEN, which is not set/);
    assert.deepEqual(requests, []);
    // A token that cannot see the repository: refused too.
    const blind: PullRequestApi = { ...w.github, check: async () => Promise.reject(new OpenPrError("DEVCREW_GITHUB_PR_TOKEN may not see acme/shop")) };
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: blind, now: NOW }), /may not see acme\/shop/);

    const result = JSON.parse(readFileSync(path.join(w.proposal, "result.json"), "utf8"));
    writeFileSync(path.join(w.proposal, "result.json"), JSON.stringify({ ...result, base: "release" }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW }), /"release" is not a branch on acme\/shop/);
    writeFileSync(path.join(w.proposal, "result.json"), JSON.stringify(result));

    writeFileSync(path.join(w.proposal, "pr.json"), JSON.stringify({ url: "https://github.com/acme/shop/pull/3" }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW }), /already a pull request: https:\/\/github\.com\/acme\/shop\/pull\/3/);
    rmSync(path.join(w.proposal, "pr.json"));

    git(w.bare, "branch", "devcrew/raise-a-to-2-keep-the-rest-20261118-1130", "main");
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW }), /already exists.*only pushes new branches/);
    assert.equal(w.opened.length + notReady.opened.length + gitlab.opened.length, 0);
    assert.equal(git(w.bare, "for-each-ref", "--format=%(refname)").trim(), "refs/heads/devcrew/raise-a-to-2-keep-the-rest-20261118-1130\nrefs/heads/main", "nothing pushed");
  } finally {
    for (const x of [notReady, gitlab, w]) rmSync(x.root, { recursive: true, force: true });
  }
});

test("files outside the spec keep the pull request closed until a person accepts exactly them (decision D10)", async () => {
  const w = makeWorld();
  try {
    const resultFile = path.join(w.proposal, "result.json");
    const result = JSON.parse(readFileSync(resultFile, "utf8"));
    const outside = [{ file: "test/app.test.js", why: "The new value needs a test, and the spec named no test file." }];
    writeFileSync(resultFile, JSON.stringify({ ...result, edits: { ...result.edits, outside } }));
    await assert.rejects(
      planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW }),
      /changes a file outside its spec \(test\/app\.test\.js\)\. A person must read and accept them first: press Accept these files/,
    );

    // The page shows them, then a person accepts them: once, and only for a proposal that has any.
    const id = path.basename(w.proposal);
    const shown = await readProposal(w.root, id);
    assert.deepEqual([shown.outside, shown.outsideAccepted], [outside, null]);
    const accepted = await acceptOutsideFiles(w.root, id, NOW);
    assert.deepEqual(accepted, { files: ["test/app.test.js"], acceptedAt: NOW.toISOString() });
    assert.deepEqual((await readProposal(w.root, id)).outsideAccepted, accepted);
    await assert.rejects(acceptOutsideFiles(w.root, id), /already accepted/);
    assert.ok((await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW })).branch.startsWith("devcrew/"), "now it can be opened");

    // An acceptance covers only the files it names.
    writeFileSync(resultFile, JSON.stringify({ ...result, edits: { ...result.edits, outside: [...outside, { file: "app.js", why: "x" }] } }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW }), /changes 2 files outside its spec \(test\/app\.test\.js, app\.js\)/);
    writeFileSync(resultFile, JSON.stringify(result));
    await assert.rejects(acceptOutsideFiles(w.root, id), /no file outside its spec; there is nothing to accept/);
    assert.equal(w.opened.length, 0, "nothing was opened");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a pull request that cannot be opened after the push says which branch was left", async () => {
  const w = makeWorld();
  try {
    const refusing: PullRequestApi = {
      ...w.github,
      openDraft: async () => Promise.reject(new OpenPrError("Opening the pull request on acme/shop failed: GitHub answered 422 (GitHub says: Validation Failed).")),
    };
    const plan = await planOpenPr(w.proposal, { run: w.run, github: refusing, now: NOW });
    await assert.rejects(
      openPr(plan, { run: w.run, github: refusing, confirm: async () => true }),
      /branch devcrew\/raise-a-to-2-keep-the-rest-20261118-1130 was pushed, but the pull request could not be opened: Opening the pull request on acme\/shop failed: GitHub answered 422/,
    );
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("GitHub's API with the pull-request token: one GET to check, one POST for a draft, the token only in the Authorization header and never in an error (decision D13)", async () => {
  const token = "github_pat_11AAAA0secretsecretsecretWXYZ";
  const repo = { owner: "acme", repo: "shop" };
  const sent: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  let answer: () => Response = () => new Response("{}", { status: 200 });
  const api = (apiUrl = "https://api.github.com") =>
    gitHubPullRequests({ apiUrl, token, fetchImpl: async (url, init) => (sent.push({ url, ...init }), answer()) });

  // Checking: a GET of the repository, nothing more.
  await api().check(repo);
  assert.deepEqual([sent[0]!.method, sent[0]!.url, sent[0]!.body], ["GET", "https://api.github.com/repos/acme/shop", undefined]);
  assert.equal(sent[0]!.headers.Authorization, `Bearer ${token}`);

  // Opening: a POST of a draft, from the head branch into the base.
  answer = () => new Response(JSON.stringify({ number: 7, html_url: "https://github.com/acme/shop/pull/7" }), { status: 201 });
  const url = await api().openDraft(repo, { base: "main", head: "devcrew/x-20261118-1130", title: "Raise a", body: "Nothing here is merged." });
  assert.equal(url, "https://github.com/acme/shop/pull/7");
  assert.deepEqual([sent[1]!.method, sent[1]!.url], ["POST", "https://api.github.com/repos/acme/shop/pulls"]);
  assert.deepEqual(JSON.parse(sent[1]!.body!), { title: "Raise a", head: "devcrew/x-20261118-1130", base: "main", body: "Nothing here is merged.", draft: true });
  assert.equal(sent[1]!.headers["Content-Type"], "application/json");

  // A GitHub Enterprise address keeps its path.
  await api("https://ghe.example/api/v3/").check(repo);
  assert.equal(sent[2]!.url, "https://ghe.example/api/v3/repos/acme/shop");
  assert.ok(sent.every((s) => !s.url.includes(token) && !(s.body ?? "").includes(token)), "the token is only ever a header");

  // Refusals, in plain words, with GitHub's own reason; never the token, even when GitHub repeats it.
  const errors: string[] = [];
  const refusal = async (status: number, data: unknown, run: (a: PullRequestApi) => Promise<unknown>, expected: RegExp) => {
    answer = () => new Response(JSON.stringify(data), { status });
    const error = await run(api()).then(() => assert.fail("should be refused"), (e: Error) => e);
    assert.ok(error instanceof OpenPrError);
    assert.match(error.message, expected);
    errors.push(error.message);
  };
  const open = (a: PullRequestApi) => a.openDraft(repo, { base: "main", head: "devcrew/x", title: "t", body: "b" });
  await refusal(401, { message: "Bad credentials" }, (a) => a.check(repo), /refused DEVCREW_GITHUB_PR_TOKEN: it is wrong or has expired \(GitHub says: Bad credentials\)/);
  await refusal(404, { message: "Not Found" }, (a) => a.check(repo), /DEVCREW_GITHUB_PR_TOKEN may not see acme\/shop.*Pull requests: read and write/);
  await refusal(403, { message: `Resource not accessible by personal access token ${token}` }, open, /may not open pull requests on acme\/shop \(GitHub says: Resource not accessible by personal access token …\)/);
  await refusal(
    422,
    { message: "Validation Failed", errors: [{ message: "A pull request already exists for acme:devcrew/x." }] },
    open,
    /GitHub answered 422 \(GitHub says: Validation Failed; A pull request already exists for acme:devcrew\/x\.\)/,
  );
  await refusal(201, { number: 8 }, open, /gave no address/);
  answer = () => {
    throw new Error(`connect ECONNREFUSED with ${token}`);
  };
  const offline = await api().check(repo).then(() => assert.fail("should fail"), (e: Error) => e);
  assert.match(offline.message, /GitHub could not be reached/);
  errors.push(offline.message);
  assert.ok(errors.every((m) => !m.includes(token) && !m.includes("secretsecret")), "no error message holds the token");
});
