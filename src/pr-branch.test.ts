// DevCrew's own copy of one of its pull requests' branches (item 4.3), on
// real repositories: a local bare repository stands in for GitHub. The
// branch is fetched into DevCrew's folder, and the target is byte for byte
// what it was.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveCommit } from "./diff.ts";
import { fetchPrBranch, isPrBranch, PrBranchError, repoForBase } from "./pr-branch.ts";

const GITHUB_URL = "https://github.com/acme/shop.git";
const BRANCH = "devcrew/raise-a-20261118-0900";

/** No line-ending conversion from this computer's git settings. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
}

const has = (repo: string, sha: string): boolean => {
  try {
    execFileSync("git", ["cat-file", "-e", sha], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Every file under a folder, .git included, with its bytes: any write shows up. */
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

/** "GitHub" with main and DevCrew's pull request branch; a target clone of main only, whose origin is the GitHub URL. */
function makeWorld() {
  const root = mkdtempSync(path.join(tmpdir(), "devcrew-pr-branch-"));
  const bare = path.join(root, "github.git");
  const target = path.join(root, "target");
  const prClone = path.join(root, "pr");
  const copies = path.join(root, "devcrew", ".cache", "pr-branches");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(target);
  git(target, "init", "-q", "-b", "main");
  writeFileSync(path.join(target, "a.js"), "const a = 1;\n");
  git(target, "add", "-A");
  git(target, "commit", "-q", "-m", "base");
  git(target, "push", "-q", bare, "main");
  git(target, "remote", "add", "origin", GITHUB_URL);
  // DevCrew's pull request, built elsewhere and pushed: it exists only on "GitHub".
  git(root, "clone", "-q", bare, prClone);
  git(prClone, "checkout", "-q", "-b", BRANCH);
  writeFileSync(path.join(prClone, "a.js"), "const a = 2;\n");
  writeFileSync(path.join(prClone, "b.js"), "export const b = 1;\n");
  git(prClone, "add", "-A");
  git(prClone, "commit", "-q", "-m", "Raise a to 2");
  git(prClone, "push", "-q", "origin", BRANCH);
  const head = git(prClone, "rev-parse", "HEAD").trim();
  const options = { dir: copies, fetchUrl: (url: string) => (url === GITHUB_URL ? bare : url) };
  return { root, bare, target, prClone, copies, head, options };
}

test("only devcrew/* branch names are fetched, and anything else is refused before a folder is made", async () => {
  for (const ok of [BRANCH, "devcrew/a/b", "devcrew/fix_1.2"]) assert.equal(isPrBranch(ok), true, ok);
  for (const bad of ["main", "devcrew/", "devcrew/../main", "devcrew/-x", "devcrew/.hidden", "devcrew/x.lock", "devcrew/a b", "devcrew/x/", "devcrew/x.", "refs/heads/devcrew/x", "devcrew/x;rm", "devcrew/a//b"]) {
    assert.equal(isPrBranch(bad), false, bad);
  }
  const w = makeWorld();
  try {
    for (const bad of ["main", "feature/x", "devcrew/../main"]) {
      await assert.rejects(fetchPrBranch(w.target, bad, w.options), PrBranchError, bad);
    }
    assert.equal(existsSync(w.copies), false, "nothing was made");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("the branch is fetched into DevCrew's own copy, which reads like the target at that branch; the target is byte for byte unchanged", async () => {
  const w = makeWorld();
  try {
    const before = snapshot(w.target);
    assert.equal(has(w.target, w.head), false);
    const fetched = await fetchPrBranch(w.target, BRANCH, w.options);
    assert.equal(fetched.commit, w.head);
    assert.equal(path.dirname(fetched.repoRoot), path.resolve(w.copies), "in DevCrew's folder");
    assert.match(path.basename(fetched.repoRoot), /^acme__shop-[0-9a-f]{10}\.git$/);
    assert.equal(await resolveCommit(fetched.repoRoot, BRANCH), w.head);
    assert.equal(git(fetched.repoRoot, "show", `${BRANCH}:b.js`), "export const b = 1;\n");
    // The target's history is borrowed, not copied: the base commit is readable through it.
    const base = git(w.target, "rev-parse", "HEAD").trim();
    assert.equal(git(fetched.repoRoot, "rev-parse", `${BRANCH}^`).trim(), base);
    assert.equal(git(fetched.repoRoot, "remote", "get-url", "origin").trim(), GITHUB_URL, "open-pr pushes to the target's origin");
    assert.deepEqual(snapshot(w.target), before, "no file of the target, .git included, changed");
    assert.equal(has(w.target, w.head), false, "the target never got the pull request's commit");

    // Which repository each base is read from.
    assert.equal(await repoForBase(w.target, "main", w.options), path.resolve(w.target));
    assert.equal(await repoForBase(w.target, BRANCH, w.options), fetched.repoRoot);

    // The branch moves on GitHub: fetching again follows it, in the same copy.
    writeFileSync(path.join(w.prClone, "a.js"), "const a = 22;\n");
    git(w.prClone, "commit", "-q", "-am", "Again");
    git(w.prClone, "push", "-q", "origin", BRANCH);
    const again = await fetchPrBranch(w.target, BRANCH, w.options);
    assert.equal(again.repoRoot, fetched.repoRoot);
    assert.equal(again.commit, git(w.prClone, "rev-parse", "HEAD").trim());
    assert.equal(await resolveCommit(again.repoRoot, BRANCH), again.commit);
    assert.deepEqual(snapshot(w.target), before);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a branch not fetched yet, a missing branch, another folder or a non-GitHub origin is refused clearly", async () => {
  const w = makeWorld();
  try {
    await assert.rejects(repoForBase(w.target, BRANCH, w.options), /has not fetched it yet/);
    await assert.rejects(repoForBase(w.target, "devcrew/../x", w.options), PrBranchError);
    await assert.rejects(fetchPrBranch(w.target, "devcrew/not-on-github", w.options), /Fetching devcrew\/not-on-github from https:\/\/github\.com\/acme\/shop\.git failed/);
    const fetched = await fetchPrBranch(w.target, BRANCH, w.options);

    // Another folder holding the same repository gets a copy of its own, since each lends its own objects.
    const other = path.join(w.root, "other");
    git(w.root, "clone", "-q", "--no-local", w.target, other);
    git(other, "remote", "set-url", "origin", GITHUB_URL);
    await assert.rejects(repoForBase(other, BRANCH, w.options), /has not fetched it yet/);
    const second = await fetchPrBranch(other, BRANCH, w.options);
    assert.notEqual(second.repoRoot, fetched.repoRoot);

    // Only GitHub origins: DevCrew fetches from where open-pr pushes.
    git(other, "remote", "set-url", "origin", "https://gitlab.example/acme/shop.git");
    await assert.rejects(fetchPrBranch(other, BRANCH, w.options), /not a GitHub repository/);
    git(other, "remote", "remove", "origin");
    await assert.rejects(fetchPrBranch(other, BRANCH, w.options), /has no "origin" remote/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});
