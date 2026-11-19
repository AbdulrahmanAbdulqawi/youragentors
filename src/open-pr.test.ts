// open-pr end to end on real repositories: a local bare repository stands in
// for GitHub (the runner rewrites the GitHub URL to it), and gh is faked.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { branchName, describePlan, fixBranchName, OpenPrError, openPr, parseGitHubRemote, planOpenPr, type Runner, runProgram } from "./open-pr.ts";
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

interface World {
  root: string;
  target: string;
  bare: string;
  proposal: string;
  base: string;
  gh: { args: string[]; input?: string }[];
  run: Runner;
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

  const gh: World["gh"] = [];
  const run: Runner = async (program, args, opts) => {
    if (program === "gh") {
      gh.push({ args, input: opts?.input });
      return "Creating draft pull request\nhttps://github.com/acme/shop/pull/7\n";
    }
    return runProgram(program, args.map((a) => (a === GITHUB_URL ? bare : a)), opts);
  };
  return { root, target, bare, proposal, base, gh, run };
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
    const plan = await planOpenPr(w.proposal, { run: w.run, now: NOW });
    assert.equal(plan.branch, "devcrew/raise-a-to-2-keep-the-rest-20261118-1130");
    assert.deepEqual(plan.github, { owner: "acme", repo: "shop" });
    assert.equal(plan.title, "Raise a to 2.");

    // The spec's own title wins over the cut goal.
    const specFile = path.join(w.proposal, "spec.json");
    const original = readFileSync(specFile, "utf8");
    writeFileSync(specFile, JSON.stringify({ ...JSON.parse(original), title: "Raise a to two" }));
    assert.equal((await planOpenPr(w.proposal, { run: w.run, now: NOW })).title, "Raise a to two");
    writeFileSync(specFile, original);
    assert.equal(plan.remoteBaseCommit, w.base);

    let asked = "";
    const opened = await openPr(plan, { run: w.run, confirm: async (q) => ((asked = q), true) });
    assert.match(asked, /DRAFT pull request; DevCrew never merges it/);
    assert.match(asked, /Type yes/);
    assert.equal(opened!.url, "https://github.com/acme/shop/pull/7");

    // On "GitHub": main is where it was, and the new branch is base + exactly the patch.
    assert.equal(git(w.bare, "rev-parse", "main").trim(), w.base, "main is not touched");
    assert.equal(git(w.bare, "rev-parse", plan.branch).trim(), opened!.commit);
    assert.equal(git(w.bare, "rev-parse", `${plan.branch}^`).trim(), w.base, "one commit on top of the base");
    assert.equal(git(w.bare, "show", `${plan.branch}:app.js`), "const a = 2;\n");
    assert.equal(git(w.bare, "show", `${plan.branch}:test/app.test.js`), "test();\n");

    // One gh call: a draft pull request into main from the new branch, body from stdin.
    assert.equal(w.gh.length, 1);
    const { args, input } = w.gh[0]!;
    assert.deepEqual(args.slice(0, 3), ["pr", "create", "--draft"]);
    assert.deepEqual([args[args.indexOf("--base") + 1], args[args.indexOf("--head") + 1], args[args.indexOf("--repo") + 1]], ["main", plan.branch, "acme/shop"]);
    assert.deepEqual(args.slice(-2), ["--body-file", "-"]);
    assert.match(input!, /Nothing here is merged/);
    assert.match(input!, /## Handoff from the implementer\n\nRaised a to 2/);
    assert.match(input!, /- \[ \] a is 2 in the app/);
    assert.ok(input!.includes(`\`base000\`..\`${opened!.commit.slice(0, 7)}\``), "the review names the pushed commit");
    assert.ok(!input!.includes("5c4a7c4"), "not the scratch commit the reviewers read");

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

    const plan = await planOpenPr(w.proposal, { run: w.run, now: NOW });
    assert.equal(plan.fix, true);
    assert.equal(plan.baseBranch, prBranch);
    assert.equal(plan.branch, "devcrew/raise-a-fix-20261118-1130");
    assert.match(plan.body, /A fix for DevCrew's pull request on `devcrew\/raise-a-20261118-0900`\.\*\* It goes into that branch/);
    assert.match(describePlan(plan), /Into: +devcrew\/raise-a-20261118-0900, as a DRAFT pull request[\s\S]*A fix for DevCrew's pull request/);

    const opened = await openPr(plan, { run: w.run, confirm: async () => true });
    assert.equal(git(w.bare, "rev-parse", prBranch).trim(), w.base, "the pull request's own branch is not pushed to");
    assert.equal(git(w.bare, "rev-parse", `${plan.branch}^`).trim(), w.base, "the fix is one commit on top of it");
    assert.equal(git(w.bare, "rev-parse", plan.branch).trim(), opened!.commit);
    const { args } = w.gh[0]!;
    assert.deepEqual([args[args.indexOf("--base") + 1], args[args.indexOf("--head") + 1]], [prBranch, plan.branch]);
    assert.ok(args.includes("--draft"));

    // A plain proposal on main is not a fix.
    writeFileSync(resultFile, JSON.stringify({ ...JSON.parse(readFileSync(resultFile, "utf8")), base: "main" }));
    rmSync(path.join(w.proposal, "pr.json"), { force: true });
    const plain = await planOpenPr(w.proposal, { run: w.run, now: NOW });
    assert.equal(plain.fix, false);
    assert.doesNotMatch(plain.body, /A fix for DevCrew's pull request/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("without yes nothing is pushed and no pull request is opened", async () => {
  const w = makeWorld();
  try {
    const plan = await planOpenPr(w.proposal, { run: w.run, now: NOW });
    assert.equal(await openPr(plan, { run: w.run, confirm: async () => false }), undefined);
    assert.equal(git(w.bare, "for-each-ref", "--format=%(refname)").trim(), "refs/heads/main");
    assert.equal(w.gh.length, 0);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("refused before anything is pushed: not ready, not GitHub, no such base branch, already a pull request, branch already there", async () => {
  const notReady = makeWorld({ status: "not ready" });
  const gitlab = makeWorld({ origin: "https://gitlab.com/acme/shop.git" });
  const w = makeWorld();
  try {
    await assert.rejects(planOpenPr(notReady.proposal, { run: notReady.run }), /"not ready", not ready.*Only a ready proposal/);
    await assert.rejects(planOpenPr(gitlab.proposal, { run: gitlab.run }), /not a GitHub repository/);

    const result = JSON.parse(readFileSync(path.join(w.proposal, "result.json"), "utf8"));
    writeFileSync(path.join(w.proposal, "result.json"), JSON.stringify({ ...result, base: "release" }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, now: NOW }), /"release" is not a branch on acme\/shop/);
    writeFileSync(path.join(w.proposal, "result.json"), JSON.stringify(result));

    writeFileSync(path.join(w.proposal, "pr.json"), JSON.stringify({ url: "https://github.com/acme/shop/pull/3" }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, now: NOW }), /already a pull request: https:\/\/github\.com\/acme\/shop\/pull\/3/);
    rmSync(path.join(w.proposal, "pr.json"));

    git(w.bare, "branch", "devcrew/raise-a-to-2-keep-the-rest-20261118-1130", "main");
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, now: NOW }), /already exists.*only pushes new branches/);
    assert.equal(w.gh.length + notReady.gh.length + gitlab.gh.length, 0);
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
      planOpenPr(w.proposal, { run: w.run, now: NOW }),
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
    assert.ok((await planOpenPr(w.proposal, { run: w.run, now: NOW })).branch.startsWith("devcrew/"), "now it can be opened");

    // An acceptance covers only the files it names.
    writeFileSync(resultFile, JSON.stringify({ ...result, edits: { ...result.edits, outside: [...outside, { file: "app.js", why: "x" }] } }));
    await assert.rejects(planOpenPr(w.proposal, { run: w.run, now: NOW }), /changes 2 files outside its spec \(test\/app\.test\.js, app\.js\)/);
    writeFileSync(resultFile, JSON.stringify(result));
    await assert.rejects(acceptOutsideFiles(w.root, id), /no file outside its spec; there is nothing to accept/);
    assert.equal(w.gh.length, 0, "nothing was opened");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a pull request that cannot be opened after the push says which branch was left", async () => {
  const w = makeWorld();
  try {
    const failingGh: Runner = async (program, args, opts) => {
      if (program === "gh") throw new OpenPrError("gh pr failed: not logged in");
      return w.run(program, args, opts);
    };
    const plan = await planOpenPr(w.proposal, { run: failingGh, now: NOW });
    await assert.rejects(
      openPr(plan, { run: failingGh, confirm: async () => true }),
      /branch devcrew\/raise-a-to-2-keep-the-rest-20261118-1130 was pushed, but the pull request could not be opened: gh pr failed: not logged in/,
    );
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});
