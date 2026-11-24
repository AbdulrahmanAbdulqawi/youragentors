import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { createLearnApi, type LessonView } from "./learn-api.ts";
import { answerGuess, newLesson, planned, runStarted } from "./lesson.ts";
import type { ImplementArgs } from "./lesson-run.ts";
import { loadPracticeBugs, readFix } from "./practice.ts";

const dir = mkdtempSync(path.join(tmpdir(), "devcrew-learn-api-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });
const db = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;
const teacher: CallModel = async (request) => ({
  text: request.system.includes("checks the learner understood")
    ? '{"question": "ليش؟", "options": ["التاريخ بصيغة غلط", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
    : request.system.includes("Make the exercise")
      ? JSON.stringify({ line: 'assert.equal(booking.date, "2026-11-24");', options: ['assert.equal(booking.date, "2026-11-24");', "a", "b"], correct: 0 })
      : '{"explanation": "شرح قصير."}',
  inputTokens: 1,
  outputTokens: 1,
  costUsd: 0.01,
  apiDurationMs: 1,
});

test("a lesson cut off in its run by a restart carries on when the screen starts again, in the same copy", async () => {
  const lessonsDir = path.join(dir, "lessons");
  mkdirSync(lessonsDir, { recursive: true });
  const at = new Date().toISOString();
  const guess = { question: "وين؟", options: ["في التاريخ", "في الزر", "في الإنترنت"], correct: 0, why: "شرح." };
  const lesson = answerGuess(runStarted(planned(newLesson("abcdef012345", "Salem", "beginner", "booking-date", at), "شرح.", guess)), 0, at);
  // As the job store left it when the screen stopped: still running, mid-run, with its copy made.
  writeFileSync(
    path.join(lessonsDir, "abcdef012345.json"),
    JSON.stringify({ id: "abcdef012345", state: "running", message: "watching", startedAt: at, record: { lesson, spentUsd: 0.05, root: "/the-copy", baseCommit: "base" } }),
  );
  const files = await readFix((await loadPracticeBugs()).find((b) => b.id === "booking-date")!);
  const runs: ImplementArgs[] = [];
  const api = createLearnApi({
    db,
    config: () => config,
    callModel: teacher,
    readJson: async () => ({}),
    lessonsDir,
    practiceCopies: path.join(dir, "practice"),
    implement: async (args) => {
      runs.push(args);
      return { status: "ready", headline: "Ready.", reasons: [], patch: "+x", files, costUsd: 0.1 };
    },
  });
  await api.ready;
  const getLesson = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons/abcdef012345"))!;
  let view = (await getLesson.run("/api/learn/lessons/abcdef012345".match(getLesson.pattern)!, {} as never, new URL("http://x"))) as LessonView;
  for (let i = 0; i < 100 && view.state === "watching"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    view = (await getLesson.run("/api/learn/lessons/abcdef012345".match(getLesson.pattern)!, {} as never, new URL("http://x"))) as LessonView;
  }
  assert.equal(runs.length, 1, "the run carried on by itself");
  assert.equal(runs[0]!.lessonId, "abcdef012345", "under the lesson's own key, so it picks up its saved steps");
  assert.equal(runs[0]!.root, "/the-copy", "in the copy it had, not a new one");
  assert.equal(view.state, "your-turn");
});

test("an unknown lesson is a 404, and lessons are listed by learner", async () => {
  const api = createLearnApi({ db, config: () => config, callModel: teacher, readJson: async () => ({}), lessonsDir: path.join(dir, "none"), practiceCopies: path.join(dir, "p2") });
  await api.ready;
  const getLesson = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons/000000000000"))!;
  await assert.rejects(getLesson.run("/api/learn/lessons/000000000000".match(getLesson.pattern)!, {} as never, new URL("http://x")), (e: Error & { status?: number }) => e.status === 404);
  const list = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons"))!;
  assert.deepEqual(await list.run(["/api/learn/lessons"] as unknown as RegExpMatchArray, {} as never, new URL("http://x/api/learn/lessons?learner=Nobody")), { lessons: [] });
});
