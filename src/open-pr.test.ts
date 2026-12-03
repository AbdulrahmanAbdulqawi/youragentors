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
  joinStack,
  OpenPrError,
  openPr,
  parseGitHubRemote,
  planOpenPr,
  type PullRequestApi,
  type Runner,
  runProgram,
} from "./open-pr.ts";
import { acceptOutsideFiles, readProposal } from "./proposals.ts";
import { fetchPrBranch } from "./pr-branch.ts";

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
    // What GitHub shows names the product, Your Agentors, never the repository's own name (CLAUDE.md, 2026-11-28).
    assert.match(pr.body, /^> Draft opened by Your Agentors /);
    assert.doesNotMatch(pr.body, /DevCrew/);
    const commitMessage = git(w.bare, "log", "-1", "--format=%B", plan.branch);
    assert.match(commitMessage, /Proposed by Your Agentors;/);
    assert.doesNotMatch(commitMessage, /DevCrew/);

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
    assert.match(plan.body, /A fix for Your Agentors' pull request on `devcrew\/raise-a-20261118-0900`\.\*\* It goes into that branch/);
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
    assert.doesNotMatch(plain.body, /A fix for Your Agentors' pull request/);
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
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, github: noToken, now: NOW }), /pushes the branch and opens the pull request with DEVCREW_GITHUB_TOKEN, which is not set/);
    assert.deepEqual(requests, []);
    // A token that cannot see the repository: refused too.
    const blind: PullRequestApi = { ...w.github, check: async () => Promise.reject(new OpenPrError("DEVCREW_GITHUB_TOKEN may not see acme/shop")) };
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
  await refusal(401, { message: "Bad credentials" }, (a) => a.check(repo), /refused DEVCREW_GITHUB_TOKEN: it is wrong or has expired \(GitHub says: Bad credentials\)/);
  await refusal(404, { message: "Not Found" }, (a) => a.check(repo), /DEVCREW_GITHUB_TOKEN may not see acme\/shop.*Contents and Pull requests: read and write/);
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

test("the push and its checks go to GitHub's https address with the one token as a header, whatever form the origin has (decision D18)", async () => {
  const token = "github_pat_11AAAA0secretsecretsecretWXYZ";
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const api = gitHubPullRequests({ apiUrl: "https://api.github.com", token, fetchImpl: async () => new Response("{}", { status: 200 }) });
  // git gets the token as a header for that one command, with the person's own credential helper switched off.
  const seen: string[][] = [];
  await api.git!(async (_program, args) => (seen.push(args), "ok"), ["ls-remote", "--heads", "https://github.com/acme/shop.git"]);
  assert.deepEqual(seen[0]!.slice(0, 4), ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`, "-c", "credential.helper="]);
  assert.ok(seen[0]!.every((a) => !a.includes(token)), "the token itself is in no argument, only its header form");
  // What git says is cleaned of the token, in both forms, and says what the token needs.
  const failed = await api.git!(async () => Promise.reject(new Error(`git push failed: fatal: ${token} ${basic} 403`)), ["push"]).then(() => assert.fail("should fail"), (e: Error) => e);
  assert.ok(failed instanceof OpenPrError);
  assert.ok(!failed.message.includes(token) && !failed.message.includes(basic), "no error holds the token");
  assert.match(failed.message, /Contents and Pull requests: read and write/);
  // No token: refused before git runs.
  const none = gitHubPullRequests({ apiUrl: "https://api.github.com" });
  let ran = false;
  await assert.rejects(none.git!(async () => ((ran = true), ""), ["push"]), /DEVCREW_GITHUB_TOKEN, which is not set/);
  assert.equal(ran, false);

  // An origin written the ssh way: checks and the push still go to https://github.com/acme/shop.git, through the token.
  const w = makeWorld({ origin: "git@github.com:acme/shop.git" });
  try {
    const through: string[][] = [];
    const github: PullRequestApi = { ...w.github, git: (run, args) => (through.push(args), run("git", args)) };
    const plan = await planOpenPr(w.proposal, { run: w.run, github, now: NOW });
    assert.equal(plan.pushUrl, GITHUB_URL);
    assert.equal(plan.remoteUrl, "git@github.com:acme/shop.git", "the plan still shows the origin as it is written");
    const opened = await openPr(plan, { run: w.run, github, confirm: async () => true });
    assert.deepEqual(through.map((a) => a[a.indexOf(GITHUB_URL) - 1] ?? a[0]), ["--heads", "--heads", "push"], "both checks and the push went through the token");
    assert.ok(through.every((a) => a.includes(GITHUB_URL)));
    assert.equal(git(w.bare, "rev-parse", plan.branch).trim(), opened!.commit);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("asked for its own pull request, a proposal built on another goes into that one's branch, checked file for file, and joins its GitHub stack when asked (2026-11-23)", async () => {
  const w = makeWorld();
  try {
    // Spec 1's proposal is pull request #7 on its devcrew/* branch: the base with a = 2.
    const proposals = path.join(w.root, "proposals");
    const parentId = "shop-aaaaaaa-2026-11-22T10-00-00-000Z";
    const childId = "shop-bbbbbbb-2026-11-22T11-00-00-000Z";
    const parentDir = path.join(proposals, parentId);
    const childDir = path.join(proposals, childId);
    mkdirSync(parentDir, { recursive: true });
    writeFileSync(path.join(w.target, "app.js"), "const a = 2;\n");
    git(w.target, "commit", "-q", "-am", "spec 1");
    const spec1 = git(w.target, "rev-parse", "HEAD").trim();
    git(w.target, "reset", "-q", "--hard", w.base);
    const parentBranch = "devcrew/raise-a-to-2-20261118-0900";
    git(w.target, "push", "-q", w.bare, `${spec1}:refs/heads/${parentBranch}`);
    writeFileSync(path.join(parentDir, "result.json"), JSON.stringify({ status: "ready", headline: "Ready.", repoRoot: w.target, base: "main", baseCommit: w.base }));
    writeFileSync(path.join(parentDir, "pr.json"), JSON.stringify({ url: "https://github.com/acme/shop/pull/7", branch: parentBranch, commit: spec1, openedAt: NOW.toISOString() }));

    // Spec 2's proposal, built and tested on spec 1's change (here the same commit stands in for DevCrew's stack copy).
    mkdirSync(childDir);
    for (const name of ["handoff.md", "review.md"]) writeFileSync(path.join(childDir, name), readFileSync(path.join(w.proposal, name)));
    writeFileSync(path.join(childDir, "spec.json"), JSON.stringify({ ticket: "t", goal: "Raise a to 3.", files: ["app.js"], checks: [] }));
    writeFileSync(path.join(childDir, "change.patch"), "diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-const a = 2;\n+const a = 3;\n");
    writeFileSync(path.join(childDir, "result.json"), JSON.stringify({ status: "ready", headline: "Ready.", repoRoot: w.target, base: spec1, baseCommit: spec1, edits: { files: ["app.js"] }, stackedOn: ["spec-1"] }));
    const fetchBranch = (root: string, branch: string) => fetchPrBranch(root, branch, { dir: path.join(w.root, "copies"), fetchUrl: () => w.bare });

    // Without its family tree, it says how to get one.
    await assert.rejects(planOpenPr(childDir, { run: w.run, github: w.github, now: NOW, fetchBranch }), /does not know yet exactly which of their proposals/);
    writeFileSync(path.join(childDir, "built-on.json"), JSON.stringify({ builtOn: [{ spec: "spec-1", proposalId: parentId }], testedOn: spec1, how: "recorded", recordedAt: NOW.toISOString() }));

    const plan = await planOpenPr(childDir, { run: w.run, github: w.github, now: NOW, fetchBranch, own: true });
    assert.equal(plan.addTo, undefined, "its own pull request, as asked");
    assert.deepEqual(plan.parent, { spec: "spec-1", proposalId: parentId, url: "https://github.com/acme/shop/pull/7", branch: parentBranch });
    assert.equal(plan.baseBranch, parentBranch, "into spec 1's pull request branch");
    assert.equal(plan.fix, false, "not a fix of that pull request");
    assert.equal(plan.baseCommit, spec1);
    assert.deepEqual(plan.stackPrs, [7]);
    assert.equal(plan.branch, "devcrew/raise-a-to-3-20261118-1130");
    assert.match(plan.body, /Built on spec-1's pull request \(https:\/\/github\.com\/acme\/shop\/pull\/7\)\.\*\* It goes into that branch/);
    assert.match(describePlan(plan), /Into: +devcrew\/raise-a-to-2-20261118-0900, as a DRAFT[\s\S]*Built on spec-1's pull request/);

    // Opened, then joined to a new GitHub stack of #7 and itself, because the person asked.
    const stacks: string[] = [];
    const github: PullRequestApi = {
      ...w.github,
      openDraft: async (r, pr) => (w.opened.push({ repo: `${r.owner}/${r.repo}`, ...pr }), "https://github.com/acme/shop/pull/8"),
      stackOf: async (_r, pr) => (stacks.push(`stackOf #${pr}`), null),
      createStack: async (_r, prs) => (stacks.push(`create ${prs.join(",")}`), { number: 3 }),
      addToStack: async () => assert.fail("nothing to add to"),
    };
    const opened = await openPr(plan, { run: w.run, github, confirm: async () => true, joinStack: true });
    assert.deepEqual(opened!.stack, { number: 3 });
    assert.deepEqual(stacks, ["stackOf #7", "create 7,8"]);
    assert.deepEqual([w.opened[0]!.base, w.opened[0]!.head], [parentBranch, plan.branch]);
    assert.equal(git(w.bare, "rev-parse", `${plan.branch}^`).trim(), spec1, "one commit on top of spec 1's pull request, so it shows only its own change");
    assert.equal(git(w.bare, "show", `${plan.branch}:app.js`), "const a = 3;\n");
    assert.equal(git(w.bare, "rev-parse", parentBranch).trim(), spec1, "spec 1's branch is never pushed to");

    // Spec 1's branch has changed on GitHub since: no longer exactly what spec 2 was tested on, so refused.
    git(w.target, "checkout", "-q", spec1);
    writeFileSync(path.join(w.target, "app.js"), "const a = 5;\n");
    git(w.target, "commit", "-q", "-am", "someone else");
    git(w.target, "push", "-q", w.bare, `HEAD:refs/heads/${parentBranch}`);
    await assert.rejects(planOpenPr(childDir, { run: w.run, github: w.github, now: NOW, fetchBranch }), /no longer holds exactly what this proposal was built and tested on/);

    // Spec 1 not a pull request yet: that one first.
    rmSync(path.join(parentDir, "pr.json"));
    rmSync(path.join(childDir, "pr.json"), { force: true });
    await assert.rejects(planOpenPr(childDir, { run: w.run, github: w.github, now: NOW, fetchBranch }), /built on spec-1's proposal \(shop-aaaaaaa-.*\), which is not a pull request yet\. Open that one first/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("one branch per plan (D21): the first spec opens the plan's pull request, each next spec is one more commit on it, never forced", async () => {
  const w = makeWorld();
  try {
    const request = "Give projects a stable id, and make names unique per owner.";
    // Spec 1 of a plan of three: its pull request is named after the plan and says the next specs come as commits.
    const first = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW, plan: { request, specs: 3 } });
    assert.equal(first.branch, "devcrew/plan-give-projects-a-stable-id-and-make-20261118-1130");
    assert.equal(first.title, request);
    assert.equal(first.commitTitle, "Raise a to 2.", "the commit keeps the spec's own words");
    assert.match(first.body, /A plan of 3 specs, on one branch\.\*\* This pull request starts with its first spec\. Your Agentors adds each next spec here as one more commit/);
    assert.equal(first.addTo, undefined);
    const opened = await openPr(first, { run: w.run, github: w.github, confirm: async () => true });
    assert.equal(opened!.url, "https://github.com/acme/shop/pull/7");
    const planBranch = first.branch;
    const spec1 = git(w.bare, "rev-parse", planBranch).trim();
    const proposals = path.join(w.root, "proposals");
    const one = path.join(proposals, "shop-aaaaaaa-2026-11-18T11-30-00-000Z");
    mkdirSync(one, { recursive: true });
    writeFileSync(path.join(one, "result.json"), JSON.stringify({ status: "ready", headline: "Ready.", repoRoot: w.target, base: "main", baseCommit: w.base }));
    writeFileSync(path.join(one, "pr.json"), JSON.stringify({ url: opened!.url, branch: planBranch, commit: spec1, openedAt: NOW.toISOString() }));
    // A plan of one spec is a plain change: named after its goal and titled after its spec, as before.
    const alone = await planOpenPr(w.proposal, { run: w.run, github: w.github, now: NOW, plan: { request, specs: 1 } });
    assert.deepEqual([alone.branch, alone.title], ["devcrew/raise-a-to-2-keep-the-rest-20261118-1130", "Raise a to 2."]);

    // Spec 2, built and tested on spec 1's change: added to that pull request as one more commit, no new one.
    const spec = (id: string, from: string, to: string, builtOn: { spec: string; proposalId: string }[], testedOn: string) => {
      const dir = path.join(proposals, id);
      mkdirSync(dir);
      for (const name of ["handoff.md", "review.md"]) writeFileSync(path.join(dir, name), readFileSync(path.join(w.proposal, name)));
      writeFileSync(path.join(dir, "spec.json"), JSON.stringify({ ticket: request, title: `Raise a to ${to}`, goal: `Raise a to ${to}.`, files: ["app.js"], checks: [] }));
      writeFileSync(path.join(dir, "change.patch"), `diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-const a = ${from};\n+const a = ${to};\n`);
      writeFileSync(path.join(dir, "result.json"), JSON.stringify({ status: "ready", headline: "Ready.", repoRoot: w.target, base: testedOn, baseCommit: testedOn, edits: { files: ["app.js"] }, stackedOn: builtOn.map((b) => b.spec) }));
      writeFileSync(path.join(dir, "built-on.json"), JSON.stringify({ builtOn, testedOn, how: "recorded", recordedAt: NOW.toISOString() }));
      return dir;
    };
    git(w.target, "fetch", "-q", w.bare, planBranch);
    const two = spec("shop-bbbbbbb-2026-11-18T12-00-00-000Z", "2", "3", [{ spec: "spec-1", proposalId: path.basename(one) }], spec1);
    const fetchBranch = (root: string, branch: string) => fetchPrBranch(root, branch, { dir: path.join(w.root, "copies"), fetchUrl: () => w.bare });
    const second = await planOpenPr(two, { run: w.run, github: w.github, now: NOW, fetchBranch, plan: { request, specs: 3 } });
    assert.deepEqual([second.branch, second.addTo], [planBranch, { spec: "spec-1", url: opened!.url }]);
    assert.match(describePlan(second), /Adds to: +devcrew\/plan-give-projects-a-stable-id-and-make-20261118-1130 +\(one more commit, never forced\)[\s\S]*no new pull request/);
    const added = await openPr(second, { run: w.run, github: w.github, confirm: async () => true });
    assert.deepEqual([added!.added, added!.url, w.opened.length], [true, opened!.url, 1], "no second pull request");
    assert.equal(git(w.bare, "rev-parse", `${planBranch}^`).trim(), spec1, "one commit on top of spec 1, fast-forward");
    assert.equal(git(w.bare, "show", `${planBranch}:app.js`), "const a = 3;\n");
    assert.equal(git(w.bare, "log", "-1", "--format=%s", planBranch).trim(), "Raise a to 3", "the commit is named after its spec");
    const spec2 = added!.commit;
    git(w.target, "fetch", "-q", w.bare, planBranch);
    writeFileSync(path.join(two, "pr.json"), JSON.stringify({ url: opened!.url, branch: planBranch, commit: spec2, openedAt: NOW.toISOString(), added: true }));

    // Spec 3, on spec 2: the same branch again. Then someone pushes to it before the yes: git refuses, nothing is lost.
    const three = spec("shop-ccccccc-2026-11-18T12-30-00-000Z", "3", "4", [{ spec: "spec-1", proposalId: path.basename(one) }, { spec: "spec-2", proposalId: path.basename(two) }], spec2);
    const third = await planOpenPr(three, { run: w.run, github: w.github, now: NOW, fetchBranch });
    assert.deepEqual([third.branch, third.addTo?.spec], [planBranch, "spec-2"]);
    git(w.target, "checkout", "-q", spec2);
    writeFileSync(path.join(w.target, "app.js"), "const a = 9;\n");
    git(w.target, "commit", "-q", "-am", "someone else");
    const theirs = git(w.target, "rev-parse", "HEAD").trim();
    git(w.target, "push", "-q", w.bare, `HEAD:refs/heads/${planBranch}`);
    await assert.rejects(openPr(third, { run: w.run, github: w.github, confirm: async () => true }), /has changed on GitHub since this was built on it, so nothing was pushed/);
    assert.equal(git(w.bare, "rev-parse", planBranch).trim(), theirs, "their commit is kept: never forced");
    // Planned again now, it is refused before the yes: the branch no longer holds what spec 3 was built on.
    await assert.rejects(planOpenPr(three, { run: w.run, github: w.github, now: NOW, fetchBranch }), /no longer holds exactly what this proposal was built and tested on/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a GitHub stack is a straight line: a pull request joins on top, or stays a plain one and says why (2026-11-23)", async () => {
  const repo = { owner: "acme", repo: "shop" };
  const added: string[] = [];
  const api = (stack: { number: number; pullRequests: number[] } | null, fail?: string): PullRequestApi => ({
    check: async () => {},
    openDraft: async () => "",
    stackOf: async () => {
      if (fail) throw new OpenPrError(fail);
      return stack;
    },
    createStack: async (_r, prs) => (added.push(`create ${prs.join(",")}`), { number: 9 }),
    addToStack: async (_r, n, prs) => (added.push(`add ${prs.join(",")} to ${n}`), { number: n }),
  });
  // #7 is the top of stack 4: #8 goes on top.
  assert.deepEqual(await joinStack(api({ number: 4, pullRequests: [5, 7] }), repo, [5, 7], 8), { number: 4 });
  assert.deepEqual(added, ["add 8 to 4"]);
  // Two specs built on the same one, run side by side: the second cannot join, and says so.
  const second = await joinStack(api({ number: 4, pullRequests: [5, 7, 8] }), repo, [5, 7], 9);
  assert.ok("notJoined" in second && /#7 already has #8 on top of it in its GitHub stack\. A stack is a straight line/.test(second.notJoined), JSON.stringify(second));
  // GitHub refuses (a token without the right, say): the pull request is open anyway, and why is kept.
  assert.deepEqual(await joinStack(api(null, "GitHub answered 403."), repo, [7], 8), { notJoined: "GitHub answered 403." });
  // A pull-request API that cannot join stacks.
  assert.deepEqual(await joinStack({ check: async () => {}, openDraft: async () => "" }, repo, [7], 8), { notJoined: "this DevCrew cannot join GitHub stacks" });
});
