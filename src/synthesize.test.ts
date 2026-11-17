import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding } from "./reviewer.ts";
import { renderReview, type ReviewMeta, synthesize } from "./synthesize.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({
  reviewer: "correctness",
  file: "src/cart.js",
  line: 5,
  severity: "blocker",
  title: "Off-by-one in the loop",
  explanation: "The loop reads one item past the end.",
  suggestion: "Use < instead of <=.",
  confidence: 0.97,
  ...over,
});

const meta: ReviewMeta = {
  base: "main",
  head: "feature/discounts",
  baseCommit: "a1b2c3d4e5f6",
  headCommit: "f6e5d4c3b2a1",
  files: 3,
  added: 6,
  deleted: 4,
  skipped: [],
  reviewers: [
    { reviewer: "correctness", ok: true, dropped: [] },
    { reviewer: "security", ok: true, dropped: [] },
    { reviewer: "tests", ok: true, dropped: [] },
  ],
  model: "claude-opus-5-5",
};

test("findings are ordered by severity, then confidence, then position", () => {
  const { issues, counts } = synthesize(
    [
      finding({ severity: "nit", line: 1, title: "nit", confidence: 0.9 }),
      finding({ severity: "should-fix", line: 20, title: "later", confidence: 0.7 }),
      finding({ severity: "blocker", line: 30, title: "less sure blocker", confidence: 0.8 }),
      finding({ severity: "should-fix", line: 10, title: "surer", confidence: 0.9 }),
      finding({ severity: "blocker", line: 5, title: "sure blocker", confidence: 0.97 }),
    ],
    0.5,
  );
  assert.deepEqual(issues.map((i) => i.title), ["sure blocker", "less sure blocker", "surer", "later", "nit"]);
  assert.deepEqual(counts, { blocker: 2, "should-fix": 2, nit: 1 });
});

test("reviewers on the same line become one issue with the highest severity and each note", () => {
  const { issues, leftOut } = synthesize(
    [
      finding({ reviewer: "correctness", file: "src/users.js", line: 5, severity: "should-fix", title: "A quote in the email breaks the query", confidence: 0.85 }),
      finding({ reviewer: "security", file: "src/users.js", line: 5, severity: "blocker", title: "SQL injection through email", confidence: 0.97 }),
      finding({ reviewer: "tests", file: "src/users.js", line: 5, severity: "should-fix", title: "No test for the new lookup", confidence: 0.75 }),
      finding({ reviewer: "correctness", file: "src/cart.js", line: 5 }),
    ],
    0.5,
  );
  assert.equal(issues.length, 2);
  const merged = issues.find((i) => i.file === "src/users.js")!;
  assert.equal(merged.severity, "blocker");
  assert.equal(merged.title, "SQL injection through email");
  assert.equal(merged.confidence, 0.97);
  assert.deepEqual(merged.reviewers, ["security", "correctness", "tests"]);
  assert.deepEqual(merged.notes.map((n) => n.title), [
    "SQL injection through email",
    "A quote in the email breaks the query",
    "No test for the new lookup",
  ]);
  assert.equal(leftOut.length, 0, "nothing was lost in the merge");
});

test("one reviewer saying the same line twice keeps its stronger note", () => {
  const weaker = finding({ severity: "nit", title: "weaker", confidence: 0.6 });
  const { issues, leftOut } = synthesize([weaker, finding({ title: "stronger" })], 0.5);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.title, "stronger");
  assert.equal(issues[0]!.notes.length, 1);
  assert.deepEqual(leftOut, [{ reason: "duplicate", finding: weaker }]);
});

test("the same line in different files, and neighbouring lines, stay separate", () => {
  const { issues } = synthesize(
    [finding({ line: 5 }), finding({ line: 6 }), finding({ file: "src/other.js", line: 5 })],
    0.5,
  );
  assert.equal(issues.length, 3);
});

test("findings below the confidence threshold are left out and counted", () => {
  const hunch = finding({ line: 40, title: "a hunch", confidence: 0.3 });
  const { issues, leftOut } = synthesize([finding(), hunch, finding({ line: 41, confidence: 0.5 })], 0.5);
  assert.deepEqual(issues.map((i) => i.line), [5, 41], "exactly at the threshold is kept");
  assert.deepEqual(leftOut, [{ reason: "low confidence", finding: hunch }]);
  // The threshold is applied before merging, so a hunch cannot ride along with a sure finding.
  const mixed = synthesize([finding(), finding({ reviewer: "tests", title: "hunch", confidence: 0.2 })], 0.5);
  assert.deepEqual(mixed.issues[0]!.reviewers, ["correctness"]);
});

test("an empty review says so plainly and is not padded", () => {
  const text = renderReview(synthesize([], 0.5), meta);
  assert.match(text, /^# Review: `feature\/discounts` into `main`\n\n\*\*Nothing worth raising\.\*\* The reviewers found no problems/);
  assert.ok(!text.includes("## "), "no section headings");
  assert.match(text, /Reviewed 3 files \(\+6 -4\), `a1b2c3d`\.\.`f6e5d4c`/);
  assert.match(text, /It is a suggestion: nobody has checked it/);
});

test("the review shows the verdict, each issue once, and who said what", () => {
  const text = renderReview(
    synthesize(
      [
        finding(),
        finding({ reviewer: "security", file: "src/users.js", severity: "blocker", title: "SQL injection through email", explanation: "The email is concatenated.", suggestion: "Use a parameter.", confidence: 0.97 }),
        finding({ reviewer: "correctness", file: "src/users.js", severity: "should-fix", title: "A quote breaks the query", explanation: "O'Brien cannot log in.", suggestion: "", confidence: 0.85 }),
        finding({ reviewer: "tests", line: 15, severity: "should-fix", title: "Test still expects a throw", confidence: 0.9 }),
        finding({ line: 2, severity: "nit", title: "Unused variable", confidence: 0.6 }),
      ],
      0.5,
    ),
    meta,
  );
  assert.match(text, /\*\*2 blockers, 1 to fix, 1 nit\.\*\*/);
  assert.match(text, /## Blockers\n\n### 1\. /);
  assert.match(text, /## Should fix\n\n### 3\. Test still expects a throw/);
  assert.match(text, /## Nits\n\n### 4\. Unused variable/);
  assert.match(text, /`src\/users\.js:5` · security, correctness · confidence 0\.97/);
  assert.match(text, /\*\*security\*\* \(blocker\): The email is concatenated\.\n\nSuggested fix: Use a parameter\./);
  assert.match(text, /\*\*correctness\*\* \(should-fix\): A quote breaks the query\. O'Brien cannot log in\./);
  assert.equal(text.match(/### \d+\./g)!.length, 4);
});

test("a reviewer that failed, and anything left out, is stated", () => {
  const text = renderReview(synthesize([finding(), finding({ line: 9, confidence: 0.2 })], 0.5), {
    ...meta,
    skipped: [{ path: "package-lock.json", reason: "extension" }],
    reviewers: [
      { reviewer: "correctness", ok: true, dropped: [{ reason: "line not in the diff", raw: {} }] },
      { reviewer: "security", ok: false, error: "Model call stopped: over the cap.", dropped: [] },
      { reviewer: "tests", ok: true, dropped: [] },
    ],
  });
  assert.match(text, /The security reviewer did not finish, so this review does not cover security\.\*\* Model call stopped/);
  assert.match(text, /1 finding below confidence 0\.50 left out, because the reviewer was not sure:/);
  assert.match(text, /1 finding dropped for not pointing at a line of the change\./);
  assert.match(text, /Not reviewed: `package-lock\.json` \(extension\)\./);

  const none = renderReview(synthesize([], 0.5), { ...meta, reviewers: [{ reviewer: "security", ok: false, error: "x", dropped: [] }] });
  assert.match(none, /\*\*No findings, but the review is incomplete\*\*/);
  assert.ok(!none.includes("Nothing worth raising"));
});

test("findings left out for low confidence are listed by title, one line each", () => {
  const text = renderReview(
    synthesize(
      [
        finding(),
        finding({ reviewer: "tests", file: "src/a.js", line: 3, severity: "nit", title: "A guess about naming", confidence: 0.2 }),
        finding({ reviewer: "correctness", file: "src/b.js", line: 8, severity: "nit", title: "Audio attachments\n  can never be found", confidence: 0.45 }),
        finding({ reviewer: "correctness", file: "src/b.js", line: 1, severity: "blocker", title: "A possible crash", confidence: 0.3 }),
        // A duplicate is left out too, but its stronger note is in the review, so it is not listed.
        finding({ severity: "nit", title: "Weaker repeat of the off-by-one", confidence: 0.6 }),
      ],
      0.5,
    ),
    meta,
  );
  const listed = text.match(/^- `.+$/gm);
  assert.deepEqual(listed, [
    "- `src/b.js:1` · correctness · blocker · confidence 0.30: A possible crash",
    "- `src/b.js:8` · correctness · nit · confidence 0.45: Audio attachments can never be found",
    "- `src/a.js:3` · tests · nit · confidence 0.20: A guess about naming",
  ]);
  assert.match(text, /3 findings below confidence 0\.50 left out, because the reviewer was not sure:\n\n- `src\/b\.js:1`/);
  assert.ok(!text.includes("Weaker repeat"), "a duplicate is not listed");

  const clean = renderReview(synthesize([finding()], 0.5), meta);
  assert.ok(!clean.includes("left out"), "nothing is said when nothing was left out");
});
