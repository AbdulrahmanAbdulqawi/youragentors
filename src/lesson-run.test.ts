import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { learnerView, LessonError } from "./lesson.ts";
import {
  answer,
  carryOn,
  type ImplementArgs,
  type ImplementRun,
  lessonCheckpointKey,
  type LessonRecord,
  type LessonRunDeps,
  startLesson,
  TEACHER_RESERVE_USD,
} from "./lesson-run.ts";
import { loadPracticeBugs, PRACTICE_DIR, readFix } from "./practice.ts";

const bugs = await loadPracticeBugs();
const booking = bugs.find((b) => b.id === "booking-date")!;
const fix = await readFix(booking);
const fakeDb = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;

/** A teacher that answers each kind of call well, at $0.01 a call, putting the right option first. */
const teacher: CallModel = async (request) => {
  const s = request.system;
  const text = s.includes("Explain the task")
    ? '{"explanation": "الزبون يحجز والحجز ما يوصل."}'
    : s.includes("guess where the problem is")
      ? '{"question": "وين المشكلة؟", "options": ["في التاريخ اللي ينرسل", "في لون الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
      : s.includes("Explain this stage")
        ? '{"explanation": "الفريق خلّص هذي الخطوة.", "moment": {"concept": "test", "text": "الاختبار يتأكد إن الكود صح."}}'
        : s.includes("Make the exercise")
          ? JSON.stringify({ line: 'assert.equal(booking.date, "2026-11-24");', options: ['assert.equal(booking.date, "2026-11-24");', 'assert.equal(booking.date, "24/11/2026");', "assert.ok(true);"], correct: 0 })
          : s.includes("checks the learner understood")
            ? '{"question": "ليش كان الحجز يفشل؟", "options": ["التاريخ بصيغة غلط", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
            : '{"explanation": "تخيّل رسالة بلغة ما يفهمها ساعي البريد."}';
  return { text, inputTokens: 300, outputTokens: 80, costUsd: 0.01, apiDurationMs: 300 };
};

const ready: ImplementRun = {
  status: "ready",
  headline: "Ready for you to look at.",
  reasons: [],
  patch: "--- a/src/booking.js\n+++ b/src/booking.js\n-    date: form.date,\n+    date: toIsoDate(form.date),",
  files: fix,
  review: "No problems found.",
  costUsd: 0.2,
};

/** Lesson deps with a fake implement run that waits for `release` before it ends with `result`. */
function setup(options: { lessonUsd?: string; result?: ImplementRun } = {}) {
  const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234", ...(options.lessonUsd ? { DEVCREW_MAX_USD_PER_LESSON: options.lessonUsd } : {}) });
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const calls: ImplementArgs[] = [];
  const copies: string[] = [];
  let saves = 0;
  const deps: LessonRunDeps = {
    teach: { db: fakeDb, config, callModel: teacher, order: (n) => [...Array(n).keys()] },
    bugs,
    copy: async (id) => {
      copies.push(id);
      return { root: "/practice-copy", baseCommit: "base" };
    },
    readBase: async (_root, _base, file) => readFile(path.join(PRACTICE_DIR, "restaurant", file), "utf8").catch(() => undefined),
    implement: async (args) => {
      calls.push(args);
      args.onActivity({ text: "The implementer is reading the project and writing the change.", stage: true });
      args.onActivity({ text: "Read src/booking.js" });
      args.onActivity({ text: "Changed src/booking.js" });
      args.onSpent(0.12);
      await released;
      args.onActivity({ text: "The three reviewers are reading the change.", stage: true });
      args.onActivity({ text: "The review is done: 0 must fix, 0 worth fixing, 0 minor." });
      return options.result ?? ready;
    },
    save: async () => {
      saves++;
    },
    now: () => "2026-11-24T12:00:00.000Z",
  };
  return { deps, release, calls, copies, saves: () => saves, config };
}

const start = (deps: LessonRunDeps) => startLesson(deps, { id: "0123456789ab", learner: "Salem", level: "beginner", bugId: "booking-date" });

test("a whole lesson: plan, guess while the crew works, explained stages, exercise, a wrong then right answer, approve", async () => {
  const { deps, release, calls, saves, config } = setup();
  const { record, done } = await start(deps);
  assert.equal(record.lesson.state, "guessing");
  assert.ok(record.lesson.plan && record.lesson.guess);
  await new Promise((r) => setImmediate(r));
  assert.ok(record.lesson.steps.length >= 3, "the run's steps are kept from the start");
  const waiting = learnerView(record.lesson);
  assert.deepEqual(waiting.steps, [], "but none is shown before the guess");
  assert.ok(waiting.stepsWaiting >= 3);

  await answer(deps, record, { kind: "guess", picked: 1 });
  assert.equal(record.lesson.state, "watching");
  assert.equal(record.lesson.guessAnswer?.correct, false);
  release();
  await done;

  assert.equal(record.lesson.state, "your-turn");
  const stages = record.lesson.steps.filter((s) => s.stage);
  assert.equal(stages.length, 2);
  for (const s of stages) assert.equal(s.explanation, "الفريق خلّص هذي الخطوة.", "each stage is explained once it has ended");
  assert.ok(record.lesson.exercise?.code.includes("السطر الناقص"), "the exercise hides a line of the real new test");
  assert.equal(calls[0]!.capUsd, Math.min(config.budget.maxUsdPerImplement, config.budget.maxUsdPerLesson - TEACHER_RESERVE_USD - 0.02), "the run gets the lesson's money after the plan, the guess and the reserve");

  await answer(deps, record, { kind: "exercise", picked: record.lesson.exercise!.correct });
  assert.equal(record.lesson.state, "checking");
  await assert.rejects(answer(deps, record, { kind: "approve" }), LessonError, "no approval before a correct answer");
  await answer(deps, record, { kind: "understand", picked: 2 });
  assert.equal(record.lesson.again.length, 1, "a wrong answer gets a second explanation");
  await answer(deps, record, { kind: "understand", picked: 0 });
  await answer(deps, record, { kind: "approve" });
  assert.equal(record.lesson.state, "done");
  // Teacher: plan, guess, two stages, exercise, understand, again = 7 calls at $0.01; the run $0.20.
  assert.ok(Math.abs(record.spentUsd - 0.27) < 1e-9, `spent ${record.spentUsd}`);
  assert.ok(saves() > 8, "the lesson is saved as it changes");
});

test("a run that ends not ready stops the lesson after the guess, with why", async () => {
  const { deps, release } = setup({ result: { status: "not ready", headline: "Not ready: the tests failed.", reasons: ["1 test failed"], costUsd: 0.3 } });
  const { record, done } = await start(deps);
  release();
  await done;
  assert.equal(record.lesson.state, "guessing", "it waits for the guess");
  await answer(deps, record, { kind: "guess", picked: 0 });
  assert.equal(record.lesson.state, "not-ready");
  assert.match(record.lesson.stopReason!, /the tests failed/);
});

test("a lesson cut off in its run carries on in the same copy, under the same checkpoint key", async () => {
  const first = setup();
  const { record } = await start(first.deps);
  assert.equal(first.copies.length, 1);
  // The screen stopped while the run was going: the record is what was saved.
  const saved: LessonRecord = JSON.parse(JSON.stringify(record));
  assert.equal(saved.lesson.run, undefined);

  const second = setup();
  second.release();
  await carryOn(second.deps, saved);
  assert.equal(second.copies.length, 0, "the copy is not made again");
  assert.equal(second.calls[0]!.lessonId, record.lesson.id, "the run carries on under the lesson's id");
  assert.equal(second.calls[0]!.root, "/practice-copy");
  assert.equal(second.calls[0]!.project, undefined, "a practice lesson names no project: no test boxes of anyone's run on it");
  assert.equal(saved.lesson.state, "guessing");
  assert.ok(saved.lesson.run && saved.lesson.understand, "and the lesson is ready for the guess");
  assert.equal(lessonCheckpointKey("0123456789ab"), "0123456789ab/lesson");
});

test("a lesson without the money for its teacher stops before any run, saying so", async () => {
  const { deps, calls } = setup({ lessonUsd: "0.001" });
  const { record, done } = await start(deps);
  await done;
  assert.equal(record.lesson.state, "stopped");
  assert.match(record.lesson.stopReason!, /خلصت فلوس الدرس/);
  assert.equal(calls.length, 0, "the implement run never started");
});

test("a lesson whose guess question cannot be written stops, and never runs", async () => {
  const { deps, calls } = setup();
  deps.teach = { ...deps.teach, callModel: async () => ({ text: '{"question": "?"}', inputTokens: 1, outputTokens: 1, costUsd: 0.001, apiDurationMs: 1 }) };
  const { record, done } = await start(deps);
  await done;
  assert.equal(record.lesson.state, "stopped");
  assert.match(record.lesson.stopReason!, /سؤال التخمين/);
  assert.equal(calls.length, 0);
});

test("an unknown practice bug is refused before anything is spent", async () => {
  const { deps } = setup();
  await assert.rejects(startLesson(deps, { id: "0123456789ab", learner: "Salem", level: "beginner", bugId: "nope" }), /not a practice bug/);
});
