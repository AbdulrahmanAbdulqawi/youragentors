import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addedLines, DiffError } from "./diff.ts";
import { ProposalError, SCRATCH_PREFIX, withProposal } from "./proposal.ts";

/** No line-ending conversion from this computer's git settings, in the target, the clone or the patch. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

/** Every file under a folder, .git included, with a hash of its bytes: any write shows up here. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out.sort();
}

/** What the done-when names, read through git, besides the file snapshot. */
const gitState = (repo: string) => ({
  head: git(repo, "rev-parse", "HEAD"),
  refs: git(repo, "for-each-ref"),
  objects: git(repo, "count-objects", "-v"),
  // --no-optional-locks: status must not refresh the target's index itself.
  status: git(repo, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all"),
});

// Each test gives withProposal a scratch folder of its own: test files run in
// parallel, so counting scratch repositories in the shared temp folder would
// see other files' work.
const makeScratchRoot = () => mkdtempSync(path.join(tmpdir(), "devcrew-scratch-root-"));

/** A target repository: a base commit, a later commit on main, and uncommitted work. */
function makeTarget(): { repo: string; base: string } {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-target-"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "a.js"), "one\ntwo\nthree\n");
  writeFileSync(path.join(repo, "win.cs"), "class A\r\n{\r\n}\r\n");
  writeFileSync(path.join(repo, "run.sh"), "echo hi\n");
  git(repo, "add", "a.js", "win.cs");
  git(repo, "add", "--chmod=+x", "run.sh");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeFileSync(path.join(repo, "a.js"), "one\ntwo\nthree\nlater\n");
  git(repo, "commit", "-q", "-am", "later");
  // Work in progress that must survive untouched.
  writeFileSync(path.join(repo, "a.js"), "uncommitted edit\n");
  writeFileSync(path.join(repo, "notes.txt"), "untracked\n");
  return { repo, base };
}

test("a proposal is built without touching the target, its patch applies to the base, and the scratch repository is removed", async () => {
  const { repo, base } = makeTarget();
  const copy = mkdtempSync(path.join(tmpdir(), "devcrew-copy-"));
  const root = makeScratchRoot();
  try {
    const files = new Map([
      ["a.js", "one\nTWO\nnew\nthree\n"],
      ["win.cs", "class A\r\n{\r\n    int b;\r\n}\r\n"],
      ["run.sh", "echo hello\n"],
      ["test/a.test.js", "test();\n"],
    ]);
    const before = { files: snapshot(repo), git: gitState(repo) };

    let scratch = "";
    const result = await withProposal(
      repo,
      base,
      files,
      async (proposal) => {
      scratch = proposal.change.repoRoot;
      assert.ok(path.basename(scratch).startsWith(SCRATCH_PREFIX) && path.dirname(scratch) === root);
      assert.ok(existsSync(scratch), "the scratch repository exists while the proposal is used");
      assert.equal(proposal.change.baseCommit, base);
      const byPath = new Map(proposal.change.files.map((f) => [f.path, f]));
      assert.deepEqual([...byPath.keys()].sort(), ["a.js", "run.sh", "test/a.test.js", "win.cs"]);
      assert.deepEqual([...addedLines(byPath.get("a.js")!)], [2, 3], "new-file line numbers of the added lines");
      assert.deepEqual([...addedLines(byPath.get("test/a.test.js")!)], [1]);
      assert.match(git(scratch, "ls-tree", proposal.commit, "run.sh"), /^100755 /, "an executable stays executable");
      return { patch: proposal.patch };
      },
      root,
    );

    assert.ok(!existsSync(scratch), "the scratch repository is removed afterwards");
    assert.deepEqual(readdirSync(root), [], "nothing is left in the scratch folder");
    assert.deepEqual(snapshot(repo), before.files, "no file of the target, .git included, changed");
    assert.deepEqual(gitState(repo), before.git, "HEAD, refs, object count and working tree are the same");

    // The patch applies to a fresh copy of the base and gives exactly the proposed files.
    git(copy, "clone", "-q", "--no-local", repo, ".");
    git(copy, "checkout", "-q", base);
    const patchFile = path.join(copy, "..", `${path.basename(copy)}.patch`);
    writeFileSync(patchFile, result.patch);
    try {
      git(copy, "apply", "--check", patchFile);
      git(copy, "apply", patchFile);
    } finally {
      rmSync(patchFile, { force: true });
    }
    for (const [file, text] of files) assert.equal(readFileSync(path.join(copy, file), "utf8"), text, file);
    if (process.platform !== "win32") assert.ok(statSync(path.join(copy, "run.sh")).mode & 0o100, "run.sh is executable");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failure removes the scratch repository too, and leaves the target as it was", async () => {
  const { repo, base } = makeTarget();
  const root = makeScratchRoot();
  try {
    const before = snapshot(repo);

    // The caller fails while using the proposal.
    await assert.rejects(
      withProposal(
        repo,
        base,
        new Map([["a.js", "x\n"]]),
        async () => {
          throw new Error("the review failed");
        },
        root,
      ),
      /the review failed/,
    );
    // A new file under a path that is a file at the base.
    await assert.rejects(
      withProposal(repo, base, new Map([["a.js/b.js", "x\n"]]), async () => assert.fail("must not be built"), root),
      (error: ProposalError) => error instanceof ProposalError && /cannot be built.*a\.js\/b\.js/.test(error.message),
    );
    assert.deepEqual(readdirSync(root), [], "no scratch repository is left behind");
    assert.deepEqual(snapshot(repo), before);

    await assert.rejects(withProposal(repo, base, new Map(), async () => 1), /No edit was accepted/);
    await assert.rejects(withProposal(repo, "--output=/tmp/x", new Map([["a.js", "x"]]), async () => 1), DiffError);
    await assert.rejects(withProposal(repo, "no-such-branch", new Map([["a.js", "x"]]), async () => 1), /not a commit/);
    const plain = mkdtempSync(path.join(tmpdir(), "devcrew-plain-"));
    mkdirSync(path.join(plain, "sub"));
    try {
      await assert.rejects(withProposal(path.join(plain, "sub"), "main", new Map([["a.js", "x"]]), async () => 1), /is not a git repository/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a shallow clone works: the proposal is built and read, and the clone is left as it was", async () => {
  // The first run on a client repository (2026-11-18) used `git clone --depth 1`, and the
  // scratch repository could not read past the clone's oldest commit.
  const { repo } = makeTarget();
  const shallow = mkdtempSync(path.join(tmpdir(), "devcrew-shallow-"));
  const root = makeScratchRoot();
  try {
    git(shallow, "clone", "-q", "--depth", "1", `file://${repo}`, ".");
    assert.equal(git(shallow, "rev-parse", "--is-shallow-repository").trim(), "true");
    const head = git(shallow, "rev-parse", "HEAD").trim();
    const before = { files: snapshot(shallow), git: gitState(shallow) };
    const result = await withProposal(
      shallow,
      head,
      new Map([["a.js", "one\ntwo\nthree\nlater\nshallow\n"]]),
      async (proposal) => {
        assert.equal(proposal.change.mergeBase, head);
        assert.deepEqual(proposal.change.files.map((f) => f.path), ["a.js"]);
        return proposal.patch;
      },
      root,
    );
    assert.match(result, /^\+shallow$/m);
    assert.deepEqual(snapshot(shallow), before.files, "no file of the clone, .git included, changed");
    assert.deepEqual(gitState(shallow), before.git);
    assert.deepEqual(readdirSync(root), [], "the scratch repository is removed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(shallow, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
