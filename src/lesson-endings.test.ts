// Every way a lesson can end (Mentor v2, item N8), with a fake teacher and a fake crew: done, or stopped for each kind
// of stop, or not ready. For each: the state, the kind of stop the page needs for its next steps, what is kept for the
// code panel and the review's points, and approve refused unless it ended done.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { CallModel } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { learnerView, LessonError, newLesson, type ReviewPoint, writingPlan } from "./lesson.ts";
import {
  answer,
  carryOn,
  HANDOFF_CHARS,
  type ImplementRun,
  type LessonRecord,
  type LessonRunDeps,
  MAX_REVIEW_POINTS,
  reviewPoints,
  reviewUnpaid,
  startLesson,
} from "./lesson-run.ts";
import { loadPracticeBugs, PRACTICE_DIR, readFix } from "./practice.ts";

const bugs = await loadPracticeBugs();
const booking = bugs.find((b) => b.id === "booking-date")!;
const fix = await readFix(booking);
const fakeDb = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;

/** A teacher that answers each kind of call well, at $0.01 a call; `fail` makes one kind of call fail as named. */
const teacher =
  (fail?: { kind: "guess" | "understand"; with: "bad reply" | "no money" }): CallModel =>
  async (request) => {
    const s = request.system;
    const kind = s.includes("guess where the problem is") ? "guess" : s.includes("checks the learner understood") ? "understand" : "other";
    if (fail && fail.kind === kind) {
      if (fail.with === "no money") throw new BudgetError("the lesson's money is used up");
      return { text: '{"question": "?"}', inputTokens: 1, outputTokens: 1, costUsd: 0.01, apiDurationMs: 1 };
    }
    const text =
      kind === "guess"
        ? '{"question": "وين المشكلة؟", "options": ["في التاريخ اللي ينرسل", "في لون الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
        : kind === "understand"
          ? '{"question": "ليش كان الحجز يفشل؟", "options": ["التاريخ بصيغة غلط", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
          : s.includes("Make the exercise")
            ? JSON.stringify({ line: 'assert.equal(booking.date, "2026-11-24");', options: ['assert.equal(booking.date, "2026-11-24");', 'assert.equal(booking.date, "24/11/2026");', "assert.ok(true);"], correct: 0 })
            : '{"explanation": "شرح قصير."}';
    return { text, inputTokens: 1, outputTokens: 1, costUsd: 0.01, apiDurationMs: 1 };
  };

const PATCH = "diff --git a/src/booking.js b/src/booking.js\n--- a/src/booking.js\n+++ b/src/booking.js\n@@ -1 +1 @@\n-    date: form.date,\n+    date: toIsoDate(form.date),\n";
const POINTS: ReviewPoint[] = [
  { severity: "should-fix", file: "src/booking.js", line: 12, title: "A date typed with dashes is not turned round" },
  { severity: "nit", file: "test/booking.test.js", line: 17, title: "The test name could say which date format" },
];
const built = { patch: PATCH, files: fix, review: "1 worth fixing.", points: POINTS };
const READY: ImplementRun = { status: "ready", headline: "Ready for you to look at.", reasons: [], ...built, costUsd: 0.2 };

/** Practice lesson deps whose crew ends with `crew`: a result, or an error it throws. */
function setup(crew: ImplementRun | Error = READY, options: { lessonUsd?: string; teacher?: CallModel } = {}) {
  const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234", ...(options.lessonUsd ? { DEVCREW_MAX_USD_PER_LESSON: options.lessonUsd } : {}) });
  const runs: number[] = [];
  const deps: LessonRunDeps = {
    teach: { db: fakeDb, config, callModel: options.teacher ?? teacher(), order: (n) => [...Array(n).keys()] },
    bugs,
    copy: async () => ({ root: "/practice-copy", baseCommit: "base" }),
    readBase: async (_root, _base, file) => readFile(path.join(PRACTICE_DIR, "restaurant", file), "utf8").catch(() => undefined),
    implement: async (args) => {
      runs.push(args.capUsd);
      args.onActivity({ text: "The implementer is reading the project and writing the change.", stage: true });
      args.onActivity({ text: "The implementer is done: it changed 2 files." });
      args.onSpent(0.1);
      if (crew instanceof Error) throw crew;
      return crew;
    },
    save: async () => {},
    now: () => "2026-11-26T12:00:00.000Z",
  };
  return { deps, runs };
}

/** Starts a practice lesson, guesses while the crew works, and waits for the run to end. */
async function lesson(deps: LessonRunDeps): Promise<LessonRecord> {
  const { record, done } = await startLesson(deps, { id: "0123456789ab", learner: "Salem", level: "beginner", bugId: "booking-date" });
  if (record.lesson.state === "guessing") await answer(deps, record, { kind: "guess", picked: 0 });
  await done;
  return record;
}

const noApprove = (deps: LessonRunDeps, record: LessonRecord) => assert.rejects(answer(deps, record, { kind: "approve" }), LessonError, "approve is never offered");

test("done: the review's points are kept with the run and shown only after the guess", async () => {
  const { deps } = setup();
  const { record, done } = await startLesson(deps, { id: "0123456789ab", learner: "Salem", level: "beginner", bugId: "booking-date" });
  await done;
  assert.equal(learnerView(record.lesson).run, undefined, "nothing of the run, its review included, before the guess");
  await answer(deps, record, { kind: "guess", picked: 0 });
  assert.deepEqual(learnerView(record.lesson).run?.points, POINTS);
  await answer(deps, record, { kind: "exercise", picked: 0 });
  await answer(deps, record, { kind: "understand", picked: 0 });
  await answer(deps, record, { kind: "approve" });
  assert.equal(record.lesson.state, "done");
  assert.equal(record.lesson.stopKind, undefined);
});

test("stopped, money: none left for the teacher before the lesson starts", async () => {
  const { deps, runs } = setup(READY, { lessonUsd: "0.001" });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "money"]);
  assert.equal(runs.length, 0);
  await noApprove(deps, record);
});

test("stopped, money: what is left after the teacher's reserve cannot pay the crew", async () => {
  const { deps, runs } = setup(READY, { lessonUsd: "0.26" });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "money"]);
  assert.match(record.lesson.stopReason!, /ما يكفي للإصلاح/);
  assert.equal(runs.length, 0, "the crew never started");
  await noApprove(deps, record);
});

test("stopped, money: the crew's run could not be paid for, said in plain words instead of a system error", async () => {
  const { deps } = setup(new BudgetError("the first turn alone would cost more than the allowance"));
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "money"]);
  assert.match(record.lesson.stopReason!, /فلوس الدرس ما كفّت شغل الفريق/);
  await noApprove(deps, record);
});

test("stopped, money: none left for the understanding question; the change is kept for the code panel", async () => {
  const { deps } = setup(READY, { teacher: teacher({ kind: "understand", with: "no money" }) });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "money"]);
  assert.equal(record.change?.patch, PATCH);
  await noApprove(deps, record);
});

test("stopped, teacher: the guess question could not be written, and the crew never ran", async () => {
  const { deps, runs } = setup(READY, { teacher: teacher({ kind: "guess", with: "bad reply" }) });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "teacher"]);
  assert.equal(runs.length, 0);
  await noApprove(deps, record);
});

test("stopped, teacher: the understanding question could not be written; the change is kept", async () => {
  const { deps } = setup(READY, { teacher: teacher({ kind: "understand", with: "bad reply" }) });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "teacher"]);
  assert.equal(record.change?.patch, PATCH);
  await noApprove(deps, record);
});

test("stopped, crew: the run failed; what it built is kept for the code panel", async () => {
  const { deps } = setup({ status: "failed", headline: "Failed: the implementer's call failed.", reasons: ["the implementer's call failed"], ...built, costUsd: 0.1 });
  const record = await lesson(deps);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "crew"]);
  assert.equal(record.change?.patch, PATCH);
  await noApprove(deps, record);
});

test("stopped, error: a plan cut off by a restart stops in plain words when the screen starts again", async () => {
  const { deps, runs } = setup();
  const record: LessonRecord = { lesson: writingPlan(newLesson("0123456789ab", "Salem", "junior", "project:shop", "2026-11-26T12:00:00.000Z")), spentUsd: 0 };
  await carryOn(deps, record);
  assert.deepEqual([record.lesson.state, record.lesson.stopKind], ["stopped", "error"]);
  assert.equal(runs.length, 0);
  await noApprove(deps, record);
});

test("not ready: why, the review's points and the change are kept; not the lesson's money", async () => {
  const { deps } = setup({ status: "not ready", headline: "Not ready: 1 problem must be fixed.", reasons: ["blocker at src/booking.js:12: the date is read the wrong way round"], ...built, costUsd: 0.3 });
  const record = await lesson(deps);
  assert.equal(record.lesson.state, "not-ready");
  assert.match(record.lesson.stopReason!, /must be fixed/);
  assert.deepEqual(learnerView(record.lesson).run, { status: "not ready", why: record.lesson.stopReason, points: POINTS });
  assert.equal(record.change?.patch, PATCH);
  await noApprove(deps, record);
});

test("not ready, money: the review could not be paid for, so the page can say to raise the limit", async () => {
  const reasons = ["the proposal was not reviewed: the implementer used the whole allowance"];
  const { deps } = setup({ status: "not ready", headline: "Not ready: the proposal was not reviewed.", reasons, patch: PATCH, files: fix, costUsd: 0.5 });
  const record = await lesson(deps);
  assert.equal(record.lesson.state, "not-ready");
  assert.equal(record.lesson.run?.outOfMoney, true);
  assert.equal(record.lesson.run?.points, undefined, "no review, no points");
  await noApprove(deps, record);
});

test("the review's points: at most a few, most serious first as the review gives them, titles cut short", () => {
  const issues = Array.from({ length: 12 }, (_, i) => ({ severity: "nit" as const, file: "a.js", line: i, title: "x".repeat(300), confidence: 0.9, reviewers: [], notes: [] }));
  const points = reviewPoints(issues);
  assert.equal(points.length, MAX_REVIEW_POINTS);
  assert.equal(points[0]!.title.length, 200);
  assert.deepEqual(Object.keys(points[0]!).sort(), ["file", "line", "severity", "title"], "nothing but what the page shows");
  assert.equal(reviewUnpaid(["the proposal was not reviewed: no money"]), true);
  assert.equal(reviewUnpaid(["1 test failed"]), false);
});

test("not ready, money: no room left for the implementer to read the plan's files; its own note is kept", async () => {
  const handoff = "I am proposing no edits, because I could not see enough of the change to make it safely.";
  const { deps } = setup({ status: "not ready", headline: "Not ready: the implementer proposed no change; its handoff says why.", reasons: ["the implementer proposed no change; its handoff says why"], handoff: handoff + " ".repeat(10) + "x".repeat(3000), cannotRead: true, costUsd: 0.13 });
  const { record, done } = await startLesson(deps, { id: "0123456789ab", learner: "Salem", level: "beginner", bugId: "booking-date" });
  await done;
  assert.equal(learnerView(record.lesson).run, undefined, "nothing of the run, its note included, before the guess");
  await answer(deps, record, { kind: "guess", picked: 0 });
  assert.equal(record.lesson.state, "not-ready");
  const run = learnerView(record.lesson).run!;
  assert.equal(run.outOfMoney, true, "the page offers to raise the limit");
  assert.equal(run.cannotRead, true);
  assert.ok(run.handoff!.startsWith(handoff), "the implementer's note, as it wrote it");
  assert.equal(run.handoff!.length, HANDOFF_CHARS, "cut to a few sentences");
  await noApprove(deps, record);
});
