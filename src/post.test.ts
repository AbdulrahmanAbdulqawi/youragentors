import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GITHUB_BODY_LIMIT, parsePullRequestUrl, planPost, postCommand, PostError, printable } from "./post.ts";

test("a pull request URL is parsed strictly", () => {
  assert.deepEqual(parsePullRequestUrl("https://github.com/AbdulrahmanAbdulqawi/devcrew/pull/12"), {
    owner: "AbdulrahmanAbdulqawi",
    repo: "devcrew",
    number: 12,
  });
  assert.equal(parsePullRequestUrl(" https://github.com/o/r.name_x-y/pull/7/ ").repo, "r.name_x-y");

  for (const bad of [
    "",
    "github.com/o/r/pull/1",
    "http://github.com/o/r/pull/1",
    "https://github.com/o/r/issues/1",
    "https://github.com/o/r/pull/0",
    "https://github.com/o/r/pull/12/files",
    "https://github.com/o/r/pull/12?x=1",
    "https://github.com/o/r/pull/abc",
    "https://github.com/o/../pull/1",
    "https://github.com/o/r --approve/pull/1",
    "https://github.com/o/r;rm -rf ./pull/1",
    "https://github.com/-o/r/pull/1",
    "https://evil.example/github.com/o/r/pull/1",
    "https://github.com.evil.example/o/r/pull/1",
    "https://gitlab.com/o/r/pull/1",
  ]) {
    assert.throws(() => parsePullRequestUrl(bad), PostError, `expected ${JSON.stringify(bad)} to be refused`);
  }
});

test("the command posts one comment-only review and can do nothing else", () => {
  const argv = postCommand({ owner: "o", repo: "r", number: 12 }, "reviews\\r-abc1234-2026.md");
  assert.deepEqual(argv, ["gh", "pr", "review", "12", "--repo", "o/r", "--comment", "--body-file", "reviews/r-abc1234-2026.md"]);
  for (const forbidden of ["--approve", "-a", "--request-changes", "-r", "merge", "push", "close", "--body"]) {
    assert.ok(!argv.includes(forbidden), `the command must never contain ${forbidden}`);
  }
  assert.equal(argv.filter((a) => a === "--comment").length, 1);
});

test("the printed command is safe to paste", () => {
  assert.equal(
    printable(["gh", "pr", "review", "12", "--repo", "o/r", "--comment", "--body-file", "reviews/a b.md"]),
    'gh pr review 12 --repo o/r --comment --body-file "reviews/a b.md"',
  );
  assert.equal(printable(["x", 'a"b$c`d']), 'x "a\\"b\\$c\\`d"');
});

test("the plan says plainly that nothing was posted, and gives the command", () => {
  const plan = planPost("https://github.com/o/r/pull/12", "reviews/r.md", "# Review\n\nNothing worth raising.\n");
  assert.equal(plan.blocked, undefined);
  assert.match(plan.text, /^DRY RUN: nothing was posted\./);
  assert.match(plan.text, /Pull request: o\/r#12/);
  assert.match(plan.text, /ONE comment-only review: it does not approve, request changes, merge or push/);
  assert.match(plan.text, /\n {2}gh pr review 12 --repo o\/r --comment --body-file reviews\/r\.md$/);
});

test("a review too long for GitHub is not offered as a command", () => {
  const plan = planPost("https://github.com/o/r/pull/12", "reviews/r.md", "x".repeat(GITHUB_BODY_LIMIT + 1));
  assert.match(plan.blocked!, /65,537 characters; GitHub accepts at most 65,536/);
  assert.ok(!plan.text.includes("gh pr review"));
  assert.equal(planPost("https://github.com/o/r/pull/12", "reviews/r.md", "x".repeat(GITHUB_BODY_LIMIT)).blocked, undefined);
});

test("nothing in the posting code can start a process or reach the network", () => {
  const source = readFileSync(new URL("./post.ts", import.meta.url), "utf8");
  // The module has no imports at all, so it has nothing to run a command or open a connection with.
  assert.ok(!/^\s*import\s/m.test(source), "post.ts must not import anything");
  for (const forbidden of ["child_process", "execFile", "spawn", "fetch(", "node:http", "node:net", "import(", "require("]) {
    assert.ok(!source.includes(forbidden), `post.ts must not use ${forbidden}`);
  }
});
