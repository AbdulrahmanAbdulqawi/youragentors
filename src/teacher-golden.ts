// The teacher's golden set (Mentor v1, item M5): for each practice bug, the teacher calls of one lesson (plan, guess,
// one stage, exercise, understanding question), made for real and scored by code. No model judges another.
//
// What is checked, beyond what src/teacher.ts already checks on every reply:
// - the guess question's correct option names the real bug area (a pattern per bug);
// - neither the plan nor the guess question and its options give the fix away before the run (a pattern per bug);
// - the understanding question's correct option is about the real cause;
// - the exercise hides a line of the real new test;
// - the lesson's teacher calls together cost less than the set's cap.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { loadPracticeBugs, fixDiff, PRACTICE_DIR, readFix } from "./practice.ts";
import type { Level } from "./lesson.ts";
import { teach, type TeachDeps, type TeachRequest, type TeachResult } from "./teacher.ts";

const caseSchema = z.object({
  bug: z.string(),
  guessCorrect: z.string(),
  understandCorrect: z.string(),
  mustNotGiveAway: z.string(),
  stage: z.string(),
  stageLines: z.array(z.string()).min(1),
});

const setSchema = z.object({
  description: z.string().optional(),
  level: z.enum(["beginner", "junior"]),
  maxTeacherUsdPerLesson: z.number().positive(),
  cases: z.array(caseSchema).min(1),
});

export type TeacherCase = z.infer<typeof caseSchema>;
export type TeacherGoldenSet = z.infer<typeof setSchema>;

export async function loadTeacherGolden(file: string): Promise<TeacherGoldenSet> {
  const set = setSchema.parse(JSON.parse(await readFile(file, "utf8")));
  for (const c of set.cases) for (const pattern of [c.guessCorrect, c.understandCorrect, c.mustNotGiveAway]) new RegExp(pattern, "u");
  return set;
}

/** The `test(...)` blocks of `fixed` that `base` does not have: the test the fix adds. */
export function newTests(base: string, fixed: string): string {
  const blocks = (text: string) => text.split(/\n(?=test\()/).map((b) => b.trim()).filter((b) => b.startsWith("test("));
  const before = new Set(blocks(base));
  return blocks(fixed).filter((b) => !before.has(b)).join("\n\n");
}

/** What a lesson's teacher calls gave, by call: the reply when it passed its checks, or why not. */
export type CaseReplies = { [K in "plan" | "guess" | "stage" | "exercise" | "understand"]: TeachResult<K> };

export interface Check {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface CaseScore {
  bug: string;
  passed: boolean;
  checks: Check[];
  costUsd: number;
}

/** Scores one lesson's replies against its case. Pure. */
export function scoreCase(c: TeacherCase, replies: CaseReplies, exerciseTest: string, maxUsd: number): CaseScore {
  const checks: Check[] = [];
  const add = (name: string, passed: boolean, detail?: string) => checks.push({ name, passed, ...(detail ? { detail } : {}) });
  for (const kind of ["plan", "guess", "stage", "exercise", "understand"] as const) {
    const r = replies[kind];
    add(`${kind}: a reply passed the teacher's checks`, r.ok, r.ok ? undefined : r.why);
  }
  const giveAway = new RegExp(c.mustNotGiveAway, "u");
  if (replies.plan.ok) add("plan: does not give the fix away", !giveAway.test(replies.plan.value.explanation), replies.plan.value.explanation);
  if (replies.guess.ok) {
    const g = replies.guess.value;
    const shown = [g.question, ...g.options].join(" | ");
    add("guess: the question and options do not give the fix away", !giveAway.test(shown), shown);
    add("guess: the correct option names the real bug area", new RegExp(c.guessCorrect, "u").test(g.options[g.correct]!), g.options[g.correct]);
  }
  if (replies.exercise.ok) {
    const e = replies.exercise.value;
    const hidden = e.options[e.correct]!;
    add("exercise: the hidden line is from the real new test", exerciseTest.split("\n").some((l) => l.trim() === hidden), hidden);
  }
  if (replies.understand.ok) {
    const u = replies.understand.value;
    add("understand: the correct option is about the real cause", new RegExp(c.understandCorrect, "u").test(u.options[u.correct]!), u.options[u.correct]);
  }
  const costUsd = Object.values(replies).reduce((sum, r) => sum + r.costUsd, 0);
  add(`cost: under $${maxUsd.toFixed(2)} for the lesson's teacher calls`, costUsd <= maxUsd, `$${costUsd.toFixed(4)}`);
  return { bug: c.bug, passed: checks.every((x) => x.passed), checks, costUsd };
}

export interface TeacherGoldenReport {
  total: number;
  passed: number;
  totalCostUsd: number;
  cases: Array<CaseScore & { replies: CaseReplies }>;
}

/** Runs each case's teacher calls for real, one after another, each lesson under the set's cap, and scores them. */
export async function runTeacherGolden(deps: TeachDeps, set: TeacherGoldenSet, practiceDir: string = PRACTICE_DIR): Promise<TeacherGoldenReport> {
  const bugs = await loadPracticeBugs(practiceDir);
  const cases: TeacherGoldenReport["cases"] = [];
  for (const [i, c] of set.cases.entries()) {
    const bug = bugs.find((b) => b.id === c.bug);
    if (!bug) throw new Error(`golden case ${c.bug}: there is no such practice bug`);
    const fix = await readFix(bug);
    const testFile = [...fix.keys()].find((f) => f.startsWith("test/"));
    if (!testFile) throw new Error(`golden case ${c.bug}: its fix adds no test`);
    const exerciseTest = newTests(await readFile(path.join(practiceDir, "restaurant", testFile), "utf8"), fix.get(testFile)!);
    const diff = await fixDiff(bug, path.join(practiceDir, "restaurant"));
    const level: Level = set.level;
    const lessonId = `golden${String(i).padStart(6, "0")}`;
    let spent = 0;
    const ask = async <K extends TeachRequest["kind"]>(request: Extract<TeachRequest, { kind: K }>): Promise<TeachResult<K>> => {
      const result = await teach(deps, request, { lessonId, lessonLeftUsd: set.maxTeacherUsdPerLesson - spent });
      spent += result.costUsd;
      return result;
    };
    const { ticket, goal, files } = bug.spec;
    const replies: CaseReplies = {
      plan: await ask({ kind: "plan", level, ticket }),
      guess: await ask({ kind: "guess", level, ticket, goal, files }),
      stage: await ask({ kind: "stage", level, stage: c.stage, lines: c.stageLines, taught: [] }),
      exercise: await ask({ kind: "exercise", level, test: exerciseTest }),
      understand: await ask({ kind: "understand", level, ticket, diff, review: "The reviewers found no problems. The new test fails on the old code and passes with the change." }),
    };
    cases.push({ ...scoreCase(c, replies, exerciseTest, set.maxTeacherUsdPerLesson), replies });
  }
  return {
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
    totalCostUsd: cases.reduce((sum, c) => sum + c.costUsd, 0),
    cases,
  };
}
