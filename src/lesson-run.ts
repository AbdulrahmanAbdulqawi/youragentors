// The lesson runner (Mentor v1, item M6): it carries a lesson from the learner's first click to "done".
//
// 1. The teacher explains the task and writes the guess question, from the complaint and the spec alone.
// 2. The implement pipeline runs on the lesson's own copy of the practice project, with the lesson's money; its steps
//    are kept on the lesson from the start, and the teacher explains each stage once it ends.
// 3. When the run is ready, the teacher makes the exercise (the line hidden from the new test) and the understanding
//    question, from the change and the review.
// 4. The learner's answers move the lesson (src/lesson.ts holds the rules); a wrong understanding answer gets the
//    teacher's second explanation.
//
// The lesson is kept in a record the caller saves (a screen job), after every change, so a restart loses nothing; a
// lesson cut off in its run carries on from the implement run's saved step (src/checkpoint.ts), under the lesson's id.

import type { OnActivity } from "./activity.ts";
import type { CallModel } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { checkpointKey, checkpointStore } from "./checkpoint.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { planImplement, runImplement } from "./implement.ts";
import {
  addStep,
  answerExercise,
  answerGuess,
  answerUnderstanding,
  approve,
  explainAgain,
  explainStep,
  FINAL_STATES,
  type Lesson,
  type Level,
  newLesson,
  planned,
  runNotReady,
  runReady,
  runStarted,
  stop,
} from "./lesson.ts";
import type { ProjectSource } from "./lesson-source.ts";
import type { PracticeBug } from "./practice.ts";
import type { Spec } from "./spec.ts";
import { newTests } from "./teacher-golden.ts";
import { type Moment, teach, type TeachDeps, type TeachRequest, type TeachResult } from "./teacher.ts";

/** What is kept back from a lesson's money for the teacher; the implement run gets the rest. */
export const TEACHER_RESERVE_USD = 0.25;

/** What the plan says when the teacher could not explain it: the lesson goes on. */
export const PLAN_FALLBACK = "الزبون اشتكى من مشكلة في الموقع. الحين فريق المساعدين بيدوّر على السبب، ويصلّحه، ويتأكد إن الإصلاح يشتغل.";

/**
 * A lesson on the learner's own project (Mentor v2): the project, read in place at its base commit, and the plan (the
 * spec) the crew works from.
 */
export interface ProjectLesson {
  source: ProjectSource;
  spec: Spec;
}

/** A lesson as it is kept: the lesson, its money, and the code it works on. */
export interface LessonRecord {
  lesson: Lesson;
  /** What the lesson has spent so far, the implement run and the teacher together. */
  spentUsd: number;
  /** For a lesson on the learner's own project; a practice lesson has none. */
  project?: ProjectLesson;
  /** The repository the lesson reads: its own copy of the restaurant, or the learner's project itself (only read). */
  root?: string;
  baseCommit?: string;
}

/** The practice-bug id a project lesson carries, so the lesson's id field always names where it came from. */
export const projectBugId = (project: string): string => `project:${project}`;

/** The spec a lesson works from: its practice bug's, or its project's plan. */
function specOf(deps: LessonRunDeps, record: LessonRecord): Spec {
  if (record.project) return record.project.spec;
  const bug = deps.bugs.find((b) => b.id === record.lesson.bugId);
  if (!bug) throw new Error(`"${record.lesson.bugId}" is not a practice bug.`);
  return bug.spec;
}

/** Where the lesson's code is: the project itself (never copied, never written), or a fresh copy of the restaurant. */
async function codeOf(deps: LessonRunDeps, record: LessonRecord): Promise<{ root: string; baseCommit: string }> {
  if (record.project) return { root: record.project.source.root, baseCommit: record.project.source.baseCommit };
  return deps.copy(record.lesson.id);
}

/** How an implement run ended, as much of it as a lesson needs. */
export interface ImplementRun {
  status: "ready" | "not ready" | "failed";
  headline: string;
  reasons: string[];
  /** The change as a patch, when one was built. */
  patch?: string;
  /** The full new text of each changed file. */
  files?: ReadonlyMap<string, string>;
  /** What the reviewers said, in short. */
  review?: string;
  costUsd: number;
}

export interface ImplementArgs {
  lessonId: string;
  root: string;
  baseCommit: string;
  spec: Spec;
  /** The most the run may spend: what is left of the lesson after the teacher's reserve. */
  capUsd: number;
  onActivity: OnActivity;
  onSpent: (usd: number) => void;
}

export interface LessonRunDeps {
  /** The teacher's model, money and run log. */
  teach: TeachDeps;
  bugs: readonly PracticeBug[];
  /** Makes the lesson's own copy of the practice project (src/practice.ts). */
  copy: (lessonId: string) => Promise<{ root: string; baseCommit: string }>;
  /** A file of the copy at its base commit; undefined when it is not there. */
  readBase: (root: string, baseCommit: string, file: string) => Promise<string | undefined>;
  /** Runs the implement pipeline (implementWithPipeline below, or a fake in tests). */
  implement: (args: ImplementArgs) => Promise<ImplementRun>;
  /** Keeps the record; called after every change to the lesson. */
  save: (record: LessonRecord) => Promise<void>;
  now: () => string;
}

/** The key an implement run of a lesson saves its steps under, so a cut-off lesson carries on from them. */
export const lessonCheckpointKey = (lessonId: string): string => checkpointKey(lessonId, "lesson");

/** The implement pipeline, with the lesson's money as its cap and its steps saved under the lesson. */
export function implementWithPipeline(deps: { db: Db; config: Config; callModel: CallModel }): (args: ImplementArgs) => Promise<ImplementRun> {
  return async (args) => {
    // The run's own cap is the lesson's money left, never more than the usual cap per change.
    const capped: Config = { ...deps.config, budget: { ...deps.config.budget, maxUsdPerImplement: Math.min(deps.config.budget.maxUsdPerImplement, args.capUsd) } };
    const planned = await planImplement({ db: deps.db, config: capped, searchAvailable: false }, args.root, args.baseCommit, args.spec);
    const outcome = await runImplement(
      {
        db: deps.db,
        config: capped,
        callModel: deps.callModel,
        onActivity: args.onActivity,
        onSpent: args.onSpent,
        checkpoint: checkpointStore(deps.db, lessonCheckpointKey(args.lessonId)),
      },
      args.spec,
      planned,
    );
    return {
      status: outcome.status,
      headline: outcome.headline,
      reasons: outcome.reasons,
      ...(outcome.patch ? { patch: outcome.patch } : {}),
      ...(outcome.edits ? { files: outcome.edits.files } : {}),
      ...(outcome.review ? { review: outcome.review.markdown.slice(0, 3000) } : {}),
      costUsd: outcome.costUsd,
    };
  };
}

/** Applies a move to the record's lesson and saves it. A move that its state refuses throws, and nothing is saved. */
async function move(deps: LessonRunDeps, record: LessonRecord, change: (lesson: Lesson) => Lesson): Promise<void> {
  record.lesson = change(record.lesson);
  await deps.save(record);
}

/** Asks the teacher with what is left of the lesson's money, and counts what it cost. */
async function ask<K extends TeachRequest["kind"]>(deps: LessonRunDeps, record: LessonRecord, request: Extract<TeachRequest, { kind: K }>, capUsd: number): Promise<TeachResult<K>> {
  const result = await teach(deps.teach, request, { lessonId: record.lesson.id, lessonLeftUsd: capUsd - record.spentUsd });
  record.spentUsd += result.costUsd;
  return result;
}

/** Stops the lesson with a reason in plain words, unless it has already ended. */
async function stopWith(deps: LessonRunDeps, record: LessonRecord, reason: string): Promise<void> {
  if (!FINAL_STATES.includes(record.lesson.state)) await move(deps, record, (l) => stop(l, reason));
}

const moneyGone = (error: unknown) => error instanceof BudgetError;

/**
 * Starts a lesson: the plan, the guess question, the copy, and the implement run in the background. Returns the record
 * at once (the learner can guess while the crew works) and `done`, which settles when the run has ended and the
 * lesson has its exercise and question, or has stopped.
 */
export async function startLesson(
  deps: LessonRunDeps,
  input: { id: string; learner: string; level: Level } & ({ bugId: string } | { project: ProjectLesson }),
): Promise<{ record: LessonRecord; done: Promise<void> }> {
  const bugId = "project" in input ? projectBugId(input.project.source.project) : input.bugId;
  const record: LessonRecord = {
    lesson: newLesson(input.id, input.learner, input.level, bugId, deps.now()),
    spentUsd: 0,
    ...("project" in input ? { project: input.project } : {}),
  };
  const spec = specOf(deps, record);
  const capUsd = deps.teach.config.budget.maxUsdPerLesson;
  await deps.save(record);
  try {
    const plan = await ask(deps, record, { kind: "plan", level: input.level, ticket: spec.ticket }, capUsd);
    const guess = await ask(deps, record, { kind: "guess", level: input.level, ticket: spec.ticket, goal: spec.goal, files: spec.files }, capUsd);
    if (!guess.ok) {
      await stopWith(deps, record, "المعلّم ما قدر يكتب سؤال التخمين لهذا الدرس. جرّب تبدأ الدرس مرة ثانية.");
      return { record, done: Promise.resolve() };
    }
    await move(deps, record, (l) => planned(l, plan.ok ? plan.value.explanation : PLAN_FALLBACK, guess.value));
  } catch (error) {
    if (!moneyGone(error)) throw error;
    await stopWith(deps, record, `وقف الدرس: خلصت فلوس الدرس قبل ما يبدأ (${(error as Error).message})`);
    return { record, done: Promise.resolve() };
  }
  // The code is found (a practice copy made) and the run started before the learner gets the lesson, so their guess
  // is never early.
  const code = await codeOf(deps, record);
  record.root = code.root;
  record.baseCommit = code.baseCommit;
  await move(deps, record, runStarted);
  return { record, done: carryOn(deps, record) };
}

/**
 * Runs, or carries on, a lesson's implement run and what follows it. For a lesson that was cut off: call it with the
 * saved record, and the implement run carries on from its saved step (the same checkpoint key, the same copy).
 */
export async function carryOn(deps: LessonRunDeps, record: LessonRecord): Promise<void> {
  const spec = specOf(deps, record);
  if (FINAL_STATES.includes(record.lesson.state) || record.lesson.run) return;
  const capUsd = deps.teach.config.budget.maxUsdPerLesson;
  if (!record.root || !record.baseCommit) {
    const code = await codeOf(deps, record);
    record.root = code.root;
    record.baseCommit = code.baseCommit;
  }
  if (record.lesson.state === "planned") await move(deps, record, runStarted);

  const implementCap = Math.min(deps.teach.config.budget.maxUsdPerImplement, capUsd - TEACHER_RESERVE_USD - record.spentUsd);
  if (implementCap <= 0) {
    await stopWith(deps, record, "وقف الدرس: ما بقى من فلوس الدرس ما يكفي للإصلاح.");
    return;
  }

  // The teacher explains each stage once it has ended, one at a time; a stage it cannot explain is shown without.
  let explaining = Promise.resolve();
  let teaching = true;
  const explain = (stageIndex: number) => {
    explaining = explaining.then(async () => {
      if (!teaching || FINAL_STATES.includes(record.lesson.state)) return;
      const steps = record.lesson.steps;
      const stage = steps[stageIndex]!;
      const nextStage = steps.findIndex((s, i) => i > stageIndex && s.stage);
      const lines = steps.slice(stageIndex + 1, nextStage < 0 ? undefined : nextStage).map((s) => s.text);
      const taught = steps.map((s) => s.moment?.concept).filter((c): c is Moment => c !== undefined);
      try {
        const reply = await ask(deps, record, { kind: "stage", level: record.lesson.level, stage: stage.text, lines, taught }, capUsd);
        if (reply.ok) await move(deps, record, (l) => explainStep(l, stageIndex, reply.value.explanation, reply.value.moment));
      } catch (error) {
        if (!moneyGone(error)) throw error;
        teaching = false; // The teacher's money is used up: the rest of the run is shown without explanations.
      }
    });
  };

  let currentStage = -1;
  let implementSpent = 0;
  const run = await deps.implement({
    lessonId: record.lesson.id,
    root: record.root,
    baseCommit: record.baseCommit,
    spec,
    capUsd: implementCap,
    onActivity: (line) => {
      if (FINAL_STATES.includes(record.lesson.state)) return;
      record.lesson = addStep(record.lesson, { text: line.text, ...(line.stage ? { stage: true } : {}) });
      if (line.stage) {
        if (currentStage >= 0) explain(currentStage);
        currentStage = record.lesson.steps.length - 1;
      }
      // Saved again whole at the next change, so one failed save here loses nothing for good.
      deps.save(record).catch(() => {});
    },
    onSpent: (usd) => {
      record.spentUsd += usd - implementSpent;
      implementSpent = usd;
    },
  });
  record.spentUsd += run.costUsd - implementSpent;
  if (currentStage >= 0) explain(currentStage);
  await explaining;

  if (FINAL_STATES.includes(record.lesson.state)) return;
  if (run.status === "failed") return stopWith(deps, record, `وقف الدرس: ${run.headline}`);
  if (run.status === "not ready") return move(deps, record, (l) => runNotReady(l, [run.headline, ...run.reasons].join(" ")));

  try {
    const exercise = await makeExercise(deps, record, run, capUsd);
    const understand = await ask(
      deps,
      record,
      { kind: "understand", level: record.lesson.level, ticket: spec.ticket, diff: run.patch ?? "", review: run.review ?? "The reviewers found no problems." },
      capUsd,
    );
    if (!understand.ok) return stopWith(deps, record, "المعلّم ما قدر يكتب سؤال الفهم، فما نقدر نكمّل للموافقة. جرّب الدرس مرة ثانية.");
    await move(deps, record, (l) => runReady(l, understand.value, exercise));
  } catch (error) {
    if (!moneyGone(error)) throw error;
    await stopWith(deps, record, `وقف الدرس: خلصت فلوس الدرس قبل سؤال الفهم (${(error as Error).message})`);
  }
}

/** The exercise from the test the change added, when there is one and the teacher could make it. */
async function makeExercise(deps: LessonRunDeps, record: LessonRecord, run: ImplementRun, capUsd: number) {
  for (const [file, text] of run.files ?? []) {
    if (!/(^|\/)test\/|\.test\.[cm]?js$/.test(file)) continue;
    const added = newTests((await deps.readBase(record.root!, record.baseCommit!, file)) ?? "", text);
    if (added === "") continue;
    const reply = await ask(deps, record, { kind: "exercise", level: record.lesson.level, test: added }, capUsd);
    return reply.ok ? reply.value : undefined;
  }
  return undefined;
}

/** The learner's answer to the guess, the exercise or the understanding question, or their approval. */
export async function answer(
  deps: LessonRunDeps,
  record: LessonRecord,
  what: { kind: "guess" | "exercise" | "understand"; picked: number } | { kind: "approve" },
): Promise<void> {
  const at = deps.now();
  if (what.kind === "approve") return move(deps, record, (l) => approve(l, at));
  if (what.kind === "guess") return move(deps, record, (l) => answerGuess(l, what.picked, at));
  if (what.kind === "exercise") return move(deps, record, (l) => answerExercise(l, what.picked, at));
  await move(deps, record, (l) => answerUnderstanding(l, what.picked, at));
  const last = record.lesson.understandAnswers.at(-1)!;
  if (last.correct) return;
  const question = record.lesson.understand!;
  try {
    const again = await ask(
      deps,
      record,
      { kind: "again", level: record.lesson.level, question: question.question, options: question.options, picked: what.picked, correct: question.correct },
      deps.teach.config.budget.maxUsdPerLesson,
    );
    if (again.ok) await move(deps, record, (l) => explainAgain(l, again.value.explanation));
  } catch (error) {
    // Out of money: the learner tries again without a second explanation.
    if (!moneyGone(error)) throw error;
  }
}
