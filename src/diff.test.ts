import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { planReview } from "./budget.ts";
import { addedLines, DiffError, parseDiff, readChange, renderChange, renderSkipped, shownLines } from "./diff.ts";
import { priceFor } from "./pricing.ts";

const modified = `diff --git a/src/port.js b/src/port.js
index 1111111..2222222 100644
--- a/src/port.js
+++ b/src/port.js
@@ -1,5 +1,6 @@ function start() {
 const http = require("http");
-const port = 4321;
+const port = Number(process.env.PORT) || 4321;
+const host = "0.0.0.0";

 http.createServer(handler)
   .listen(port);
@@ -20,3 +21,3 @@ function stop() {
   server.close();
-  log("stopped")
+  log("stopped");
 }
`;

test("a modified file is parsed with exact old and new line numbers", () => {
  const [file] = parseDiff(modified);
  assert.ok(file);
  assert.deepEqual([file.path, file.status, file.binary, file.hunks.length], ["src/port.js", "modified", false, 2]);

  const [first, second] = file.hunks;
  assert.deepEqual(
    [first!.oldStart, first!.oldLines, first!.newStart, first!.newLines, first!.section],
    [1, 5, 1, 6, "function start() {"],
  );
  assert.deepEqual(
    first!.lines.map((l) => [l.kind, l.oldLine, l.newLine]),
    [
      ["context", 1, 1],
      ["del", 2, undefined],
      ["add", undefined, 2],
      ["add", undefined, 3],
      ["context", 3, 4],
      ["context", 4, 5],
      ["context", 5, 6],
    ],
  );
  assert.equal(first!.lines[2]!.text, "const port = Number(process.env.PORT) || 4321;");
  assert.deepEqual(second!.lines.map((l) => l.newLine), [21, undefined, 22, 23]);

  assert.deepEqual([...addedLines(file)], [2, 3, 22]);
  assert.deepEqual([...shownLines(file)], [1, 2, 3, 4, 5, 6, 21, 22, 23]);
});

test("added, deleted, renamed and binary files are told apart", () => {
  const files = parseDiff(`diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 4444444..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-only line
diff --git a/old name.md b/docs/new name.md
similarity index 90%
rename from old name.md
rename to docs/new name.md
index 5555555..6666666 100644
--- a/old name.md
+++ b/docs/new name.md
@@ -3 +3 @@
-before
+after
diff --git a/logo.png b/logo.png
index 7777777..8888888 100644
Binary files a/logo.png and b/logo.png differ
`);
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.binary, f.oldPath]),
    [
      ["new.txt", "added", false, undefined],
      ["gone.txt", "deleted", false, undefined],
      ["docs/new name.md", "renamed", false, "old name.md"],
      ["logo.png", "modified", true, undefined],
    ],
  );
  assert.deepEqual([...addedLines(files[0]!)], [1, 2]);
  assert.equal(addedLines(files[1]!).size, 0);
  // A hunk header without a count means one line.
  assert.deepEqual([files[2]!.hunks[0]!.oldLines, files[2]!.hunks[0]!.newLines], [1, 1]);
  assert.deepEqual([...addedLines(files[2]!)], [3]);
});

test("content that looks like diff syntax stays content", () => {
  const [file] = parseDiff(`diff --git a/notes.md b/notes.md
index 1..2 100644
--- a/notes.md
+++ b/notes.md
@@ -1,3 +1,4 @@
 # Notes
--- old separator
+++ b/not-a-file.md
+@@ -9,9 +9,9 @@ not a hunk
 end
\\ No newline at end of file
`);
  assert.equal(file!.path, "notes.md");
  assert.equal(file!.hunks.length, 1);
  assert.deepEqual(
    file!.hunks[0]!.lines.map((l) => [l.kind, l.newLine, l.text]),
    [
      ["context", 1, "# Notes"],
      ["del", undefined, "-- old separator"],
      ["add", 2, "++ b/not-a-file.md"],
      ["add", 3, "@@ -9,9 +9,9 @@ not a hunk"],
      ["context", 4, "end"],
    ],
  );
});

test("CRLF diffs and empty input parse cleanly", () => {
  assert.deepEqual(parseDiff(""), []);
  const [file] = parseDiff(modified.replace(/\n/g, "\r\n"));
  assert.deepEqual([...addedLines(file!)], [2, 3, 22]);
  assert.equal(file!.hunks[0]!.lines[2]!.text, "const port = Number(process.env.PORT) || 4321;");
});

test("the rendered change numbers only lines that exist in the new file", () => {
  const text = renderChange(parseDiff(modified));
  assert.match(text, /^=== src\/port\.js \(modified\) ===$/m);
  assert.match(text, /^@@ new lines 1-6 \| function start\(\) \{ @@$/m);
  assert.match(text, /^     2 \+ const port = Number\(process\.env\.PORT\) \|\| 4321;$/m);
  assert.match(text, /^       - const port = 4321;$/m);
  assert.match(text, /^     4   $/m);
});

test("files left out of the diff are listed for the reviewers, with why", () => {
  assert.equal(renderSkipped([]), "", "nothing is added when nothing was left out");
  assert.equal(
    renderSkipped([
      { path: "Migrations/20261101_Unique.Designer.cs", reason: "generated" },
      { path: "package-lock.json", reason: "extension" },
      { path: "logo.png", reason: "binary" },
      { path: "src/old.js", reason: "deleted" },
    ]),
    [
      "=== Not shown: part of this change, but left out of what you can read ===",
      "  Migrations/20261101_Unique.Designer.cs (generated code)",
      "  package-lock.json (lock file, image, font or other non-source file)",
      "  logo.png (binary file)",
      "  src/old.js (deleted)",
      "",
    ].join("\n"),
  );
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("readChange reads a real repository: merge base, skips, counts, bad refs", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-diff-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "app.js"), "const a = 1;\nconst b = 2;\n");
    writeFileSync(path.join(repo, "old.txt"), "to be deleted\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");

    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(repo, "app.js"), "const a = 1;\nconst b = 3;\nconst c = a + b;\n");
    writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
    writeFileSync(path.join(repo, "Model.Designer.cs"), "// generated\n");
    writeFileSync(path.join(repo, "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    git(repo, "rm", "-q", "old.txt");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "feature work");

    // main moves on after the branch point: that change is not part of the review.
    git(repo, "checkout", "-q", "main");
    writeFileSync(path.join(repo, "unrelated.js"), "// on main only\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main moves on");

    const change = await readChange(repo, "main", "feature");
    assert.deepEqual(change.files.map((f) => f.path), ["app.js"]);
    assert.deepEqual([...addedLines(change.files[0]!)], [2, 3]);
    assert.deepEqual([change.added, change.deleted], [2, 1]);
    assert.deepEqual(
      change.skipped.map((s) => `${s.path}:${s.reason}`).sort(),
      ["Model.Designer.cs:generated", "old.txt:deleted", "package-lock.json:extension", "pixel.png:binary"],
    );
    assert.notEqual(change.mergeBase, change.baseCommit);
    assert.match(change.headCommit, /^[0-9a-f]{40}$/);

    await assert.rejects(readChange(repo, "main", "no-such-branch"), DiffError);
    await assert.rejects(readChange(repo, "--output=/tmp/x", "feature"), /not a valid git ref/);
    await assert.rejects(readChange(repo, "main", "feature; rm -rf ."), /not a valid git ref/);
    await assert.rejects(readChange(path.join(repo, "nowhere"), "main", "feature"), DiffError);

    // Nothing in the repository was changed by reading it.
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a review plan gives each reviewer a share and refuses a diff that is too large", () => {
  const opus = priceFor("claude-opus-5-5").price;
  const shape = { allowanceUsd: 2, price: opus, toolBytes: 9000, maxOutputTokens: 3000, maxToolCalls: 4 };

  const small = planReview({ ...shape, promptBytes: 12_000 });
  assert.ok(Math.abs(small.reviewerUsd - 2 / 3) < 1e-9, "a third of the review each");
  assert.ok(small.toolCalls >= 1 && small.toolCalls <= 4);
  assert.ok(small.reviewerWorstCaseUsd <= small.reviewerUsd);
  assert.ok(small.worstCaseUsd <= 2);

  // A bigger diff leaves room for fewer tool calls.
  const medium = planReview({ ...shape, promptBytes: 90_000 });
  assert.ok(medium.toolCalls < small.toolCalls);

  assert.throws(
    () => planReview({ ...shape, promptBytes: 400_000 }),
    /too large to review within \$2\.00.*No model call was made/s,
  );
  // A tighter month shrinks the review with it.
  assert.throws(() => planReview({ ...shape, allowanceUsd: 0.1, promptBytes: 12_000 }), /too large to review/);
});
