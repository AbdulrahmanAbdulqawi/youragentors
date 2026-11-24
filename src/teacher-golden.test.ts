import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { fixDiff, loadPracticeBugs, PRACTICE_DIR, readFix } from "./practice.ts";
import { type CaseReplies, loadTeacherGolden, newTests, runTeacherGolden, scoreCase, type TeacherCase } from "./teacher-golden.ts";

const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });
const fakeDb = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;

const bookingCase: TeacherCase = {
  bug: "booking-date",
  guessCorrect: "تاريخ",
  understandCorrect: "تاريخ|صيغة",
  mustNotGiveAway: "2026-11-24|toIsoDate",
  stage: "testing",
  stageLines: ["Ran the tests"],
};
const exerciseTest = 'test("x", () => {\n  assert.equal(booking.date, "2026-11-24");\n});';

const good = (): CaseReplies => ({
  plan: { ok: true, value: { explanation: "الزبون يحجز والحجز ما يوصل." }, costUsd: 0.01 },
  guess: { ok: true, value: { question: "وين المشكلة؟", options: ["في الزر", "في الاتصال", "في صيغة التاريخ"], correct: 2, why: "لأن..." }, costUsd: 0.01 },
  stage: { ok: true, value: { explanation: "شغّلوا الاختبارات." }, costUsd: 0.01 },
  exercise: { ok: true, value: { code: "...", options: ['assert.equal(booking.date, "2026-11-24");', "a", "b"], correct: 0 }, costUsd: 0.01 },
  understand: { ok: true, value: { question: "ليش؟", options: ["الزر", "التاريخ بصيغة غلط", "الإنترنت"], correct: 1, why: "لأن..." }, costUsd: 0.01 },
});

test("the committed set loads, and every case names a real practice bug", async () => {
  const set = await loadTeacherGolden("golden/teacher.json");
  const bugs = (await loadPracticeBugs()).map((b) => b.id);
  assert.deepEqual(set.cases.map((c) => c.bug), bugs);
});

test("the new test of each fix is found, and the diff shows the fix", async () => {
  for (const bug of await loadPracticeBugs()) {
    const fix = await readFix(bug);
    const file = [...fix.keys()].find((f) => f.startsWith("test/"))!;
    const added = newTests(await readFile(path.join(PRACTICE_DIR, "restaurant", file), "utf8"), fix.get(file)!);
    assert.match(added, /^test\(/, `${bug.id}: a new test block`);
    assert.equal(added.match(/^test\(/gm)?.length, 1, `${bug.id}: exactly the one new test`);
  }
  const booking = (await loadPracticeBugs()).find((b) => b.id === "booking-date")!;
  const diff = await fixDiff(booking);
  assert.match(diff, /^-\s+date: form\.date,$/m);
  assert.match(diff, /^\+\s+date: toIsoDate\(form\.date\),$/m);
});

test("good replies pass every check of their case", () => {
  const score = scoreCase(bookingCase, good(), exerciseTest, 0.25);
  assert.equal(score.passed, true, JSON.stringify(score.checks.filter((c) => !c.passed)));
  assert.equal(score.costUsd, 0.05);
});

test("each kind of bad reply fails its case", () => {
  const variants: Array<[string, (r: CaseReplies) => void]> = [
    ["a reply that failed its checks", (r) => (r.stage = { ok: false, why: "not Arabic", costUsd: 0.01 })],
    ["the guess gives the fix away", (r) => r.guess.ok && (r.guess.value.options[0] = "التاريخ لازم يصير 2026-11-24")],
    ["the plan gives the fix away", (r) => r.plan.ok && (r.plan.value.explanation = "بنستخدم toIsoDate.")],
    ["the guess's correct option is not the real area", (r) => r.guess.ok && (r.guess.value.correct = 0)],
    ["the hidden line is not from the real test", (r) => r.exercise.ok && (r.exercise.value.options[0] = "assert.ok(true);")],
    ["the understanding answer is about something else", (r) => r.understand.ok && (r.understand.value.correct = 2)],
    ["the lesson costs too much", (r) => (r.plan.costUsd = 0.3)],
  ];
  for (const [what, spoil] of variants) {
    const replies = good();
    spoil(replies);
    assert.equal(scoreCase(bookingCase, replies, exerciseTest, 0.25).passed, false, what);
  }
});

test("the set runs end to end with a fake teacher: five calls a case, each in its kind", async () => {
  const kinds: string[] = [];
  const reply = (system: string, user: string): string => {
    if (system.includes("Explain the task")) return '{"explanation": "الزبون عنده مشكلة، والفريق بيدوّر عليها."}';
    if (system.includes("guess where the problem is")) {
      const area = user.includes("year-month-day") ? "في صيغة التاريخ" : user.includes("quantity") ? "في عدد الصحون" : "في وقت الحجز";
      return JSON.stringify({ question: "وين المشكلة؟", options: ["في لون الزر", "في سرعة الإنترنت", area], correct: 2, why: "شرح." });
    }
    if (system.includes("Explain this stage")) return '{"explanation": "الفريق خلّص هذي الخطوة."}';
    if (system.includes("Make the exercise")) {
      const line = /^\s*(assert\..*)$/m.exec(user.split("\n").reverse().join("\n"))![1]!.trim();
      return JSON.stringify({ line, options: [line, "assert.ok(true);", "assert.equal(1, 1);"], correct: 0 });
    }
    const cause = user.includes("toIsoDate") ? "التاريخ بصيغة غلط" : user.includes("quantity") ? "ما يحسب عدد الصحون" : "يقارن الوقت كنص";
    return JSON.stringify({ question: "ليش؟", options: ["الزر", "الإنترنت", cause], correct: 2, why: "شرح." });
  };
  const callModel: CallModel = async (request) => {
    kinds.push(request.system.slice(request.system.indexOf("Your task:"), request.system.indexOf("Your task:") + 30));
    return { text: reply(request.system, request.user), inputTokens: 400, outputTokens: 100, costUsd: 0.01, apiDurationMs: 500 };
  };
  const set = await loadTeacherGolden("golden/teacher.json");
  const report = await runTeacherGolden({ db: fakeDb, config, callModel }, set);
  assert.equal(kinds.length, 15);
  assert.equal(report.total, 3);
  assert.equal(report.passed, 3, JSON.stringify(report.cases.map((c) => c.checks.filter((x) => !x.passed))));
  assert.ok(Math.abs(report.totalCostUsd - 0.15) < 1e-9);
});
