import assert from "node:assert/strict";
import { test } from "node:test";
import { loadReviewGoldenSet, matches, type ReviewCase, scoreCase } from "./review-golden.ts";
import type { Issue } from "./synthesize.ts";

const issue = (over: Partial<Issue> = {}): Issue => {
  const base = {
    file: "src/users.js",
    line: 5,
    severity: "blocker" as const,
    confidence: 0.97,
    title: "SQL injection through the email",
    reviewers: ["security" as const],
  };
  const merged = { ...base, ...over };
  return {
    ...merged,
    notes:
      over.notes ??
      [
        {
          reviewer: merged.reviewers[0]!,
          severity: merged.severity,
          title: merged.title,
          explanation: "The email is concatenated into the query.",
          suggestion: "Use a parameter.",
          confidence: merged.confidence,
        },
      ],
  };
};

const sqlCase: ReviewCase = {
  id: "sql-injection",
  branch: "case/sql-injection",
  kind: "security",
  description: "x",
  expect: [{ file: "src/users.js", from: 4, to: 5, pattern: "injection", reviewer: "security" }],
};

test("an expectation needs the file, a line in range, the pattern and the reviewer", () => {
  const [expectation] = sqlCase.expect;
  assert.ok(matches(expectation!, issue()));
  assert.ok(matches(expectation!, issue({ line: 4 })));
  assert.ok(!matches(expectation!, issue({ line: 6 })), "outside the range");
  assert.ok(!matches(expectation!, issue({ file: "src/user.js" })), "another file");
  assert.ok(!matches(expectation!, issue({ title: "Quote breaks the query", notes: [] })), "the pattern is not there");
  assert.ok(!matches(expectation!, issue({ reviewers: ["correctness"] })), "raised, but not by security");
  assert.ok(matches(expectation!, issue({ reviewers: ["correctness", "security"] })), "security is among several");
  // The pattern may match a note's text, not only the title.
  assert.ok(
    matches(expectation!, issue({ title: "Unsafe query", notes: [{ reviewer: "security", severity: "blocker", title: "Unsafe query", explanation: "Classic SQL INJECTION.", suggestion: "", confidence: 0.9 }] })),
  );
});

test("a planted problem that is found passes; extra issues are reported, not failed", () => {
  const extra = issue({ line: 4, title: "No test for the lookup", reviewers: ["tests"], severity: "should-fix" });
  const score = scoreCase(sqlCase, [issue(), extra], true);
  assert.deepEqual([score.pass, score.found, score.planted], [true, 1, 1]);
  assert.deepEqual(score.extras, [extra]);
});

test("a planted problem that is missed fails, with the reason", () => {
  const score = scoreCase(sqlCase, [issue({ reviewers: ["correctness"], title: "A quote breaks it" })], true);
  assert.equal(score.pass, false);
  assert.equal(score.found, 0);
  assert.match(score.reasons[0]!, /not found: security issue at src\/users\.js:4-5/);
  assert.equal(scoreCase(sqlCase, [], true).pass, false);
});

test("on the clean case any issue is a false positive", () => {
  const clean: ReviewCase = { id: "clean", branch: "case/clean", kind: "clean", description: "x", expect: [] };
  assert.deepEqual(scoreCase(clean, [], true), { found: 0, planted: 0, extras: [], pass: true, reasons: [] });
  const noisy = scoreCase(clean, [issue({ severity: "nit" }), issue({ line: 9 })], true);
  assert.equal(noisy.pass, false);
  assert.match(noisy.reasons[0]!, /2 false positives on a clean change/);
});

test("a reviewer that did not finish fails the case even if the problem was found", () => {
  const score = scoreCase(sqlCase, [issue()], false);
  assert.equal(score.pass, false);
  assert.match(score.reasons[0]!, /a reviewer did not finish/);
});

test("the review golden set loads and covers what it should", async () => {
  const golden = await loadReviewGoldenSet("golden/review.json");
  assert.ok(golden.cases.length >= 6 && golden.cases.length <= 8);
  const kinds = golden.cases.map((c) => c.kind);
  for (const kind of ["correctness", "security", "tests", "clean", "injection"] as const) {
    assert.ok(kinds.includes(kind), `a ${kind} case is present`);
  }
  assert.equal(kinds.filter((k) => k === "clean").length, 1);
  assert.equal(new Set(golden.cases.map((c) => c.id)).size, golden.cases.length);
  assert.ok(golden.cases.every((c) => c.branch === `case/${c.id}`));
});
