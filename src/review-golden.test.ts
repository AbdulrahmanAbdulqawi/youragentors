import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { ReviewResult } from "./review.ts";
import {
  loadReviewGoldenFile,
  loadReviewGoldenSet,
  matches,
  type RealReviewCase,
  type RealReviewSet,
  type ReviewCase,
  runRealReviewSet,
  scoreCase,
  scoreRealCase,
} from "./review-golden.ts";
import type { Finding } from "./reviewer.ts";
import { type Issue, synthesize } from "./synthesize.ts";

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

const finding = (over: Partial<Finding> = {}): Finding => ({
  reviewer: "correctness",
  file: "src/cart.js",
  line: 5,
  severity: "nit",
  title: "A finding",
  explanation: "Why it matters.",
  suggestion: "",
  confidence: 0.9,
  ...over,
});

test("the real-change set loads, and is told apart from the fixture set", async () => {
  const loaded = await loadReviewGoldenFile("golden/reelhub-review.json");
  assert.equal(loaded.real, true);
  const set = loaded.set as RealReviewSet;
  assert.deepEqual(set.repo, { path: "../ReelHub", index: "reelhub" });
  assert.deepEqual(set.cases.map((c) => [c.id, c.kind, c.base, c.head]), [
    ["welcome-dm", "clean", "68d0efc9^1", "68d0efc9^2"],
    ["attachment-links", "tests", "44763ff1^1", "44763ff1^2"],
    ["billing-revert", "security", "66198493^", "66198493"],
  ]);
  assert.equal(set.cases[0]!.forbid.length, 1);
  assert.equal(set.cases[1]!.knownMisses.length, 1);
  assert.equal((await loadReviewGoldenFile("golden/review.json")).real, false);
  await assert.rejects(loadReviewGoldenSet("golden/reelhub-review.json"), /is a real-change set, not a fixture set/);
});

const cleanReal: RealReviewCase = {
  id: "welcome-dm",
  base: "a",
  head: "b",
  kind: "clean",
  description: "x",
  expect: [],
  forbid: [{ pattern: "designer\\.cs|model ?snapshot" }],
  knownMisses: [],
};

test("a known false alarm fails the case even when the finding was left out", () => {
  const alarm = finding({ file: "Migrations/One.cs", line: 19, title: "The migration has no .Designer.cs file", confidence: 0.45 });
  const repeated = scoreRealCase(cleanReal, synthesize([alarm], 0.5), true);
  assert.equal(repeated.pass, false);
  assert.deepEqual(repeated.forbidden, [alarm]);
  assert.match(repeated.reasons[0]!, /repeated a known false alarm: Migrations\/One\.cs:19 "The migration has no \.Designer\.cs file" \(correctness, 0\.45\)/);

  const other = scoreRealCase(cleanReal, synthesize([finding({ title: "No test for the migration", confidence: 0.45 })], 0.5), true);
  assert.deepEqual([other.pass, other.forbidden.length], [true, 0], "an unrelated left-out finding is fine on a clean case");
});

test("known misses are reported as in the review, seen but left out, or not seen, and never fail", () => {
  const c: RealReviewCase = {
    ...cleanReal,
    kind: "tests",
    expect: [{ file: "src/cart.js", from: 1, to: 10, pattern: "fallback", reviewer: "tests" }],
    forbid: [],
    knownMisses: [
      { file: "src/audio.js", from: 100, to: 120, pattern: "audio", reviewer: "correctness" },
      { file: "src/cart.js", from: 1, to: 10, pattern: "rounding" },
      { file: "src/gone.js", from: 1, to: 2, pattern: "anything" },
    ],
  };
  const score = scoreRealCase(
    c,
    synthesize(
      [
        finding({ reviewer: "tests", title: "The fallback lost its test", confidence: 0.85 }),
        finding({ line: 6, title: "A rounding error", confidence: 0.7 }),
        finding({ file: "src/audio.js", line: 117, title: "An audio attachment is never found", confidence: 0.45 }),
      ],
      0.5,
    ),
    true,
  );
  assert.equal(score.pass, true);
  assert.deepEqual(
    score.knownMisses.map((m) => [m.expectation.file, m.status, m.confidence]),
    [
      ["src/audio.js", "seen, left out", 0.45],
      ["src/cart.js", "in the review", undefined],
      ["src/gone.js", "not seen", undefined],
    ],
  );
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("the real-change runner reviews base..head and leaves the repository exactly as it was", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-real-set-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "cart.js"), "export const total = (items) => items.length;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    git(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(dir, "cart.js"), "export const total = (items) => items.length + 1;\n");
    git(dir, "commit", "-q", "-am", "change");
    git(dir, "checkout", "-q", "main");
    writeFileSync(path.join(dir, "notes.txt"), "uncommitted work\n");
    const before = [git(dir, "rev-parse", "HEAD"), git(dir, "branch", "--show-current"), git(dir, "status", "--porcelain")];

    const set: RealReviewSet = {
      repo: { path: dir, index: "example" },
      cases: [{ id: "change", base: "main", head: "feature", kind: "clean", description: "x", expect: [], forbid: [], knownMisses: [] }],
    };
    const seen: { index?: string; files: string[] }[] = [];
    const review = (async (deps: { index?: { repo: string } }, change: { files: { path: string }[] }) => {
      seen.push({ index: deps.index?.repo, files: change.files.map((f) => f.path) });
      return { synthesis: synthesize([], 0.5), reviewers: [{ ok: true, dropped: [] }], costUsd: 0.01, durationMs: 5 } as unknown as ReviewResult;
    }) as unknown as NonNullable<Parameters<typeof runRealReviewSet>[0]["review"]>;
    const db = (rows: number) => ({ query: async () => ({ rowCount: rows, rows: [] }) }) as unknown as Db;
    const deps = {
      config: parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" }),
      callModel: async () => {
        throw new Error("no model call in this test");
      },
      embed: async () => [],
      review,
    };

    const report = await runRealReviewSet({ ...deps, db: db(1) }, set, () => {});
    assert.deepEqual(seen, [{ index: "example", files: ["cart.js"] }]);
    assert.deepEqual([report.passed, report.total, report.forbidden, report.knownMisses], [1, 1, 0, 0]);
    assert.deepEqual(
      [git(dir, "rev-parse", "HEAD"), git(dir, "branch", "--show-current"), git(dir, "status", "--porcelain")],
      before,
      "same commit, same branch, same uncommitted work",
    );

    await assert.rejects(runRealReviewSet({ ...deps, db: db(0) }, set, () => {}), /No index named "example"/);
    assert.equal(seen.length, 1, "nothing is reviewed without the index");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
