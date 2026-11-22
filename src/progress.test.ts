import assert from "node:assert/strict";
import { test } from "node:test";
import { estimates, type JobStep, median, plannedSteps, progressOf, recordStepTimes } from "./progress.ts";
import type { Db } from "./db.ts";

const t = (s: number) => new Date(Date.UTC(2026, 10, 22, 12, 0, s)).toISOString();

test("a step is expected to take the median of its recent runs on this project, else on any project", () => {
  assert.equal(median([]), undefined);
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([10, 20, 30, 40]), 25);
  const history = [
    { repo: "shop", step: "write", ms: 60_000 },
    { repo: "shop", step: "write", ms: 80_000 },
    { repo: "other", step: "write", ms: 600_000 },
    { repo: "other", step: "review", ms: 20_000 },
  ];
  const mine = estimates(history, "shop");
  assert.equal(mine.get("write"), 70_000, "two runs on this project: its own median");
  assert.equal(mine.get("review"), 20_000, "none on this project: any project's");
  assert.equal(estimates(history, "new").get("write"), 80_000, "a new project: every project's runs");
  assert.equal(mine.has("tests"), false, "never timed: no estimate, not a guess");
});

test("progress counts finished steps as they took, the running one up to what it usually takes, and the rest as usual", () => {
  const expected = new Map([["write", 100_000], ["check", 2_000], ["review", 40_000]]);
  const steps: JobStep[] = [
    { step: "write", label: "Write", startedAt: t(0), endedAt: t(50) },
    { step: "check", label: "Check", startedAt: t(50), endedAt: t(52) },
    { step: "review", label: "Review", startedAt: t(52) },
  ];
  const p = progressOf(steps, plannedSteps("implement"), expected, new Date(t(62)), "running");
  assert.deepEqual(p.steps.map((s) => [s.step, s.state, s.ms]), [["write", "done", 50_000], ["check", "done", 2_000], ["review", "running", 10_000]]);
  assert.equal(p.leftMs, 30_000, "the review usually takes 40 s and has run 10 s");
  assert.equal(p.fraction, 62_000 / 92_000);
  assert.equal(p.slow, false);

  // Past its usual time: the bar stops short of the end and says it is slow, instead of running past 100%.
  const late = progressOf(steps, plannedSteps("implement"), expected, new Date(t(152)), "running");
  assert.equal(late.slow, true);
  assert.ok(late.fraction! < 1);
  assert.equal(late.leftMs, 0);
});

test("steps still to come are shown waiting; one never timed before leaves the estimate unknown, not invented", () => {
  const steps: JobStep[] = [{ step: "write", label: "Write", startedAt: t(0) }];
  const withTests = plannedSteps("implement", { tests: true });
  assert.deepEqual(withTests, ["write", "check", "review", "tests"]);
  const p = progressOf(steps, withTests, new Map([["write", 60_000], ["check", 1_000], ["review", 30_000]]), new Date(t(30)), "running");
  assert.deepEqual(p.steps.map((s) => s.state), ["running", "waiting", "waiting", "waiting"]);
  assert.equal(p.fraction, null, "the tests were never timed");
  assert.equal(p.leftMs, null);
  // A finished job is complete, whatever was expected.
  assert.equal(progressOf(steps, withTests, new Map(), new Date(t(30)), "done").fraction, 1);
});

test("a finished job's step times are stored; an unfinished step is not", async () => {
  const stored: unknown[][] = [];
  const db = { query: async (_sql: string, params: unknown[]) => (stored.push(params), { rows: [], rowCount: 1 }) } as unknown as Db;
  await recordStepTimes(db, "implement", "shop", [
    { step: "write", label: "Write", startedAt: t(0), endedAt: t(45) },
    { step: "review", label: "Review", startedAt: t(45) },
  ]);
  assert.deepEqual(stored, [["implement", "shop", "write", 45_000]]);
});
