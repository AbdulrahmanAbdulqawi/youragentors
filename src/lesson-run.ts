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
import { planImplement, proposalFiles, runImplement } from "./implement.ts";
import { readingToolNames, readingTools } from "./implementer.ts";
import { baseRunCache, getTestSuites } from "./project-tests.ts";
import { runInSandbox } from "./sandbox.ts";
import {
  addStep,
  answerExercise,
  answerGuess,
  answerUnderstanding,
  approve,
  changeTask,
  explainAgain,
  explainStep,
  FINAL_STATES,
  type Lesson,
  LessonError,
  type Level,
  newLesson,
  okPlan,
  planned,
  planWritten,
  type ProjectPlan,
  type ReviewPoint,
  runNotReady,
  runReady,
  runStarted,
  stop,
  type StopKind,
  writingPlan,
} from "./lesson.ts";
import { checkTicket, type ProjectSource } from "./lesson-source.ts";
import type { PracticeBug } from "./practice.ts";
import { DRAFT_KEY, parseSpec, type Spec } from "./spec.ts";
import { prepareSpecWriter, writeSpecDraft } from "./spec-writer.ts";
import { isTestFile, newTestOf } from "./added-tests.ts";
import { type Moment, teach, type TeachDeps, type TeachRequest, type TeachResult } from "./teacher.ts";

/** What is kept back from a lesson's money for the teacher; the implement run gets the rest. */
export const TEACHER_RESERVE_USD = 0.25;

/** What the plan says when the teacher could not explain it: the lesson goes on. */
export const PLAN_FALLBACK = "الزبون اشتكى من مشكلة في الموقع. الحين فريق المساعدين بيدوّر على السبب، ويصلّحه، ويتأكد إن الإصلاح يشتغل.";

/**
 * A lesson on the learner's own project (Mentor v2): the project, read in place at its base commit, and the plan the
 * crew works from. The plan is drafted from the task and kept as a draft file, with the "draft" line `parseSpec`
 * refuses; only the learner's OK, on the server, removes that line and gives the lesson its spec (item N3).
 */
export interface ProjectLesson {
  source: ProjectSource;
  /** The drafted plan's file text, still carrying its "draft" line. */
  draft?: string;
  /** The plan as the crew may run it: set only by the learner's OK. */
  spec?: Spec;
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
  /**
   * The crew's change, once its run has built one: the patch and each changed file's new text. A ready run on a project
   * also keeps its proposal's files, as the Implement page would save them, so a finished lesson can be sent there.
   */
  change?: { patch: string; files: Record<string, string>; proposal?: Record<string, string> };
  /** The proposal on the Implement page this lesson became, once the learner sent it (src/lesson-proposal.ts). */
  sentAs?: string;
}

/** The most a lesson may spend: a lesson on the learner's own project has its own, larger cap (decision N-D3). */
export function lessonCapUsd(config: Config, record: Pick<LessonRecord, "project">): number {
  return record.project ? config.budget.maxUsdPerProjectLesson : config.budget.maxUsdPerLesson;
}

/** The practice-bug id a project lesson carries, so the lesson's id field always names where it came from. */
export const projectBugId = (project: string): string => `project:${project}`;

/** The spec a lesson works from: its practice bug's, or its project's plan once the learner has OK'd it. */
function specOf(deps: LessonRunDeps, record: LessonRecord): Spec {
  if (record.project) {
    if (!record.project.spec) throw new LessonError("The crew cannot start yet: press OK on the plan first.");
    return record.project.spec;
  }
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
  /** The review's points, most serious first, for the learner's page (item N8). */
  points?: ReviewPoint[];
  /** The implementer's own note: what it changed, what it did not and why. Model text. */
  handoff?: string;
  /**
   * The run's money left the implementer no tool call, so it saw only the files put in its prompt, and it changed
   * nothing (yemenbreeze at $2.00, 2026-11-27): the lesson's money was short, not the plan.
   */
  cannotRead?: boolean;
  /** For a ready run on a project: the proposal folder's files, by name (src/implement.ts proposalFiles). */
  proposal?: Record<string, string>;
  costUsd: number;
}

export interface ImplementArgs {
  lessonId: string;
  /** For a lesson on the learner's own project: its name on the Projects page, so its test boxes run on the change. */
  project?: string;
  root: string;
  baseCommit: string;
  spec: Spec;
  /** The most the run may spend: what is left of the lesson after the teacher's reserve. */
  capUsd: number;
  onActivity: OnActivity;
  onSpent: (usd: number) => void;
}

/** What the spec writer gets to draft a project lesson's plan. */
export interface WritePlanArgs {
  lessonId: string;
  project: string;
  branch: string;
  root: string;
  baseCommit: string;
  /** The task as the learner typed it: untrusted, fenced by the spec writer. */
  ticket: string;
  /** The most the plan may cost: what is left of the lesson after the teacher's reserve. */
  capUsd: number;
  onActivity?: OnActivity;
  onSpent: (usd: number) => void;
}

/** A drafted plan: the checked spec, its draft file text (with the "draft" line), and what it cost. */
export interface WrittenPlan {
  spec: Spec;
  draftText: string;
  notes: string;
  removed: { entry: string; reason: string }[];
  costUsd: number;
}

export interface LessonRunDeps {
  /** The teacher's model, money and run log. */
  teach: TeachDeps;
  /** Drafts a project lesson's plan (specWriterForLessons below, or a fake in tests). Practice lessons need none. */
  writePlan?: (args: WritePlanArgs) => Promise<WrittenPlan>;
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

/**
 * The implement pipeline, with the lesson's money as its cap and its steps saved under the lesson. A project lesson's
 * change is also run against the project's own tests in its test boxes, when the Projects page has them, exactly as a
 * change from the Implement page is (Mentor v2, item N9): "ready" then also means its tests pass.
 */
export function implementWithPipeline(deps: { db: Db; config: Config; callModel: CallModel }): (args: ImplementArgs) => Promise<ImplementRun> {
  return async (args) => {
    // The run's own cap is the lesson's money left, never more than the usual cap per change.
    const capped: Config = { ...deps.config, budget: { ...deps.config.budget, maxUsdPerImplement: Math.min(deps.config.budget.maxUsdPerImplement, args.capUsd) } };
    const planned = await planImplement({ db: deps.db, config: capped, searchAvailable: false, ...(args.project ? { project: args.project } : {}) }, args.root, args.baseCommit, args.spec);
    const suites = args.project ? await getTestSuites(deps.db, args.project) : [];
    const outcome = await runImplement(
      {
        db: deps.db,
        config: capped,
        callModel: deps.callModel,
        ...(suites.length > 0 ? { tests: { suites, baseCache: baseRunCache(deps.db), run: (request) => runInSandbox({ ...request, limits: deps.config.sandbox }) } } : {}),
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
      ...(outcome.review ? { review: outcome.review.markdown.slice(0, 3000), points: reviewPoints(outcome.review.synthesis.issues) } : {}),
      ...(outcome.edits?.handoff ? { handoff: outcome.edits.handoff } : {}),
      ...(planned.prepared.plan.toolCalls === 0 && !outcome.patch ? { cannotRead: true } : {}),
      // Kept whole, so the finished lesson can become this very proposal on the Implement page (2026-11-28).
      ...(args.project && outcome.status === "ready" ? { proposal: proposalFiles(capped, args.spec, planned, outcome) } : {}),
      costUsd: outcome.costUsd,
    };
  };
}

/** The longest implementer's note a lesson keeps: a few sentences, as its prompt asks. */
export const HANDOFF_CHARS = 1500;

/** The most review points a lesson keeps, and the longest title: the page lists them, it is not the whole review. */
export const MAX_REVIEW_POINTS = 8;
const POINT_TITLE_CHARS = 200;

/** The review's issues as the learner's page shows them: how serious, where, and the reviewer's title. */
export function reviewPoints(issues: readonly { severity: ReviewPoint["severity"]; file: string; line: number; title: string }[]): ReviewPoint[] {
  return issues.slice(0, MAX_REVIEW_POINTS).map((i) => ({ severity: i.severity, file: i.file, line: i.line, title: i.title.slice(0, POINT_TITLE_CHARS) }));
}

/**
 * Whether a run that ended not ready did so because the lesson's money ran short: its review could not be paid for
 * (src/implement.ts says "the proposal was not reviewed" then).
 */
export const reviewUnpaid = (reasons: readonly string[]): boolean => reasons.some((r) => r.startsWith("the proposal was not reviewed"));

/**
 * The spec writer (`implement-spec`), drafting a project lesson's plan from the task at the lesson's base, with the
 * lesson's money as its cap. Its read-only tools read the project at the base commit, never its working tree.
 */
export function specWriterForLessons(deps: { db: Db; config: Config; callModel: CallModel }): (args: WritePlanArgs) => Promise<WrittenPlan> {
  return async (args) => {
    // The spec writer's own cap is what the lesson may spend on its plan, never more than the usual cap per run.
    const capped: Config = { ...deps.config, budget: { ...deps.config.budget, maxUsdPerRun: Math.min(deps.config.budget.maxUsdPerRun, args.capUsd) } };
    const prepared = await prepareSpecWriter({ db: deps.db, config: capped, toolNames: readingToolNames(false), project: args.project }, args.ticket, args.root, args.baseCommit);
    const draft = await writeSpecDraft(
      {
        db: deps.db,
        config: capped,
        callModel: deps.callModel,
        tools: readingTools(args.root, args.baseCommit, prepared.boundary),
        ...(args.onActivity ? { onActivity: args.onActivity } : {}),
        onSpent: args.onSpent,
      },
      args.ticket,
      prepared,
      { repoRoot: args.root, base: args.branch, baseCommit: args.baseCommit, project: args.project },
    );
    return { spec: draft.spec, draftText: draft.fileText, notes: draft.notes, removed: draft.removed, costUsd: draft.usage.costUsd };
  };
}

/** What the learner checks: the plan in its own words, nothing of the draft's machinery. */
function planView(written: WrittenPlan): ProjectPlan {
  const { spec } = written;
  return {
    goal: spec.goal,
    files: spec.files,
    checks: spec.checks.map((c) => c.why),
    forYou: spec.forYou,
    decisions: (spec.decisions ?? []).map((d) => ({ question: d.question, options: d.options ?? [] })),
    notes: written.notes,
    removed: written.removed,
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

/** Stops the lesson with a reason in plain words and its kind, unless it has already ended. */
async function stopWith(deps: LessonRunDeps, record: LessonRecord, reason: string, kind: StopKind): Promise<void> {
  if (!FINAL_STATES.includes(record.lesson.state)) await move(deps, record, (l) => stop(l, reason, kind));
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
  specOf(deps, record); // A lesson with no spec to work from is refused before anything is saved or spent.
  await deps.save(record);
  return begin(deps, record);
}

/**
 * Starts a lesson on the learner's own project (Mentor v2): the crew drafts the plan from the task, and the lesson
 * waits in `plan-to-check` for the learner's OK (`okThePlan`). Nothing else runs before it. Returns the record at once,
 * already `writing-plan`, and `done`, which settles when the plan is shown or the lesson has stopped.
 */
export async function startProjectLesson(
  deps: LessonRunDeps,
  input: { id: string; learner: string; level: Level; source: ProjectSource },
): Promise<{ record: LessonRecord; done: Promise<void> }> {
  const record: LessonRecord = {
    lesson: newLesson(input.id, input.learner, input.level, projectBugId(input.source.project), deps.now()),
    spentUsd: 0,
    project: { source: input.source },
  };
  await deps.save(record);
  return { record, done: writeThePlan(deps, record) };
}

/** Drafts the plan from the record's task, under the lesson's money, and shows it; a draft that fails stops the lesson. */
async function writeThePlan(deps: LessonRunDeps, record: LessonRecord): Promise<void> {
  const project = record.project;
  if (!project || !deps.writePlan) throw new Error("Only a lesson on a project, with a spec writer, has a plan to write.");
  await move(deps, record, writingPlan);
  // The plan comes out of the same money as the implement run: what is left after the teacher's reserve.
  const room = lessonCapUsd(deps.teach.config, record) - TEACHER_RESERVE_USD - record.spentUsd;
  if (room <= 0) return stopWith(deps, record, "وقف الدرس: ما بقى من فلوس الدرس ما يكفي لكتابة الخطة.", "money");
  let spentHere = 0;
  try {
    const { source } = project;
    const written = await deps.writePlan({
      lessonId: record.lesson.id,
      project: source.project,
      branch: source.branch,
      root: source.root,
      baseCommit: source.baseCommit,
      ticket: source.ticket,
      capUsd: room,
      onSpent: (usd) => {
        record.spentUsd += usd - spentHere;
        spentHere = usd;
      },
    });
    record.spentUsd += written.costUsd - spentHere;
    project.draft = written.draftText;
    delete project.spec;
    await move(deps, record, (l) => planWritten(l, planView(written)));
  } catch (error) {
    if (moneyGone(error)) return stopWith(deps, record, `وقف الدرس: خلصت فلوس الدرس قبل ما تنكتب الخطة (${(error as Error).message})`, "money");
    return stopWith(deps, record, `الفريق ما قدر يكتب خطة لهذي المهمة. اكتب المهمة بشكل أوضح وابدأ درس جديد. (${(error as Error).message})`, "plan");
  }
}

/**
 * The learner pressed OK on the plan: the "draft" line is removed here, on the server, the plan's open questions get
 * the learner's answers (one per question, in order), and only then is the lesson planned and its run started.
 */
export async function okThePlan(deps: LessonRunDeps, record: LessonRecord, answers: readonly string[] = []): Promise<{ done: Promise<void> }> {
  const project = record.project;
  if (!project?.draft || record.lesson.state !== "plan-to-check") throw new LessonError("Cannot OK the plan: there is no plan waiting to be checked.");
  const { [DRAFT_KEY]: _, ...plan } = JSON.parse(project.draft) as Record<string, unknown>;
  const decisions = Array.isArray(plan.decisions) ? (plan.decisions as Record<string, unknown>[]) : [];
  if (answers.length !== decisions.length) throw new LessonError(`Answer each of the plan's ${decisions.length} question(s) before pressing OK.`);
  plan.decisions = decisions.map((d, i) => {
    const answer = String(answers[i] ?? "").trim();
    if (answer === "" || answer.length > 300) throw new LessonError(`Answer the plan's question ${i + 1} in at most 300 characters.`);
    return { ...d, answer };
  });
  // parseSpec refuses a plan that still has its draft line or an unanswered question: the same rule as `implement`.
  const spec = parseSpec(plan, "the lesson's plan");
  await move(deps, record, (l) => okPlan(l, deps.now()));
  project.spec = spec;
  // As for a practice lesson: the teacher's plan and guess come back at once, and `done` settles when the run has ended.
  const started = await begin(deps, record);
  return { done: started.done };
}

/**
 * The learner wants to change the task: the lesson goes back to `draft` with the task kept, so it can be edited. With
 * a new task, the crew drafts a new plan from it at once.
 */
export async function changeTheTask(deps: LessonRunDeps, record: LessonRecord, ticket?: string): Promise<{ done: Promise<void> }> {
  const project = record.project;
  if (!project) throw new LessonError("Only a lesson on your own project has a task to change.");
  const newTicket = ticket === undefined ? undefined : checkTicket(ticket);
  await move(deps, record, changeTask);
  delete project.draft;
  delete project.spec;
  if (newTicket === undefined) return { done: Promise.resolve() };
  project.source = { ...project.source, ticket: newTicket };
  return { done: writeThePlan(deps, record) };
}

/** The teacher's plan and guess, the code found, and the run started: the same for practice and project lessons. */
async function begin(deps: LessonRunDeps, record: LessonRecord): Promise<{ record: LessonRecord; done: Promise<void> }> {
  const spec = specOf(deps, record);
  const level = record.lesson.level;
  const capUsd = lessonCapUsd(deps.teach.config, record);
  try {
    const plan = await ask(deps, record, { kind: "plan", level, ticket: spec.ticket }, capUsd);
    const guess = await ask(deps, record, { kind: "guess", level, ticket: spec.ticket, goal: spec.goal, files: spec.files }, capUsd);
    if (!guess.ok) {
      await stopWith(deps, record, "المعلّم ما قدر يكتب سؤال التخمين لهذا الدرس. جرّب تبدأ الدرس مرة ثانية.", "teacher");
      return { record, done: Promise.resolve() };
    }
    await move(deps, record, (l) => planned(l, plan.ok ? plan.value.explanation : PLAN_FALLBACK, guess.value));
  } catch (error) {
    if (!moneyGone(error)) throw error;
    await stopWith(deps, record, `وقف الدرس: خلصت فلوس الدرس قبل ما يبدأ (${(error as Error).message})`, "money");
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
  if (FINAL_STATES.includes(record.lesson.state) || record.lesson.run) return;
  // Before the plan's OK there is nothing to carry on: the crew never starts on a plan the learner has not checked.
  if (record.lesson.state === "draft" || record.lesson.state === "plan-to-check") return;
  if (record.lesson.state === "writing-plan") return stopWith(deps, record, "وقف الدرس: انقطعت كتابة الخطة. ابدأ درس جديد بنفس المهمة.", "error");
  const spec = specOf(deps, record);
  const capUsd = lessonCapUsd(deps.teach.config, record);
  if (!record.root || !record.baseCommit) {
    const code = await codeOf(deps, record);
    record.root = code.root;
    record.baseCommit = code.baseCommit;
  }
  if (record.lesson.state === "planned") await move(deps, record, runStarted);

  const implementCap = Math.min(deps.teach.config.budget.maxUsdPerImplement, capUsd - TEACHER_RESERVE_USD - record.spentUsd);
  if (implementCap <= 0) {
    await stopWith(deps, record, "وقف الدرس: ما بقى من فلوس الدرس ما يكفي للإصلاح.", "money");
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
  let run: ImplementRun;
  try {
    run = await deps.implement({
      lessonId: record.lesson.id,
      ...(record.project ? { project: record.project.source.project } : {}),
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
  } catch (error) {
    // The run could not be paid for (its plan refused, or its money ran out before it could end): stopped, saying so.
    if (!moneyGone(error)) throw error;
    if (currentStage >= 0) explain(currentStage);
    await explaining;
    return stopWith(deps, record, `وقف الدرس: فلوس الدرس ما كفّت شغل الفريق (${(error as Error).message})`, "money");
  }
  record.spentUsd += run.costUsd - implementSpent;
  // The change, for the code panel (src/learn-api.ts), which shows it only after the guess. Kept on the record only
  // once the exercise exists (or there will be none), so the line the exercise hides is never shown before it.
  const change = run.patch && run.files ? { patch: run.patch, files: Object.fromEntries(run.files), ...(run.proposal ? { proposal: run.proposal } : {}) } : undefined;
  if (currentStage >= 0) explain(currentStage);
  await explaining;

  if (FINAL_STATES.includes(record.lesson.state)) return;
  // Whatever the crew built is kept for the code panel from here on: the lesson has no exercise to give away unless it
  // goes on to "your turn" below, where the change is kept only once the exercise exists.
  if (run.status === "failed") {
    if (change) record.change = change;
    return stopWith(deps, record, `وقف الدرس: ${run.headline}`, "crew");
  }
  if (run.status === "not ready") {
    if (change) record.change = change;
    const ending = {
      points: run.points ?? [],
      outOfMoney: reviewUnpaid(run.reasons),
      cannotRead: run.cannotRead === true,
      ...(run.handoff ? { handoff: run.handoff.slice(0, HANDOFF_CHARS) } : {}),
    };
    return move(deps, record, (l) => runNotReady(l, [run.headline, ...run.reasons].join(" "), ending));
  }

  try {
    const exercise = await makeExercise(deps, record, run, capUsd);
    const understand = await ask(
      deps,
      record,
      { kind: "understand", level: record.lesson.level, ticket: spec.ticket, diff: run.patch ?? "", review: run.review ?? "The reviewers found no problems." },
      capUsd,
    );
    if (change) record.change = change;
    if (!understand.ok) return stopWith(deps, record, "المعلّم ما قدر يكتب سؤال الفهم، فما نقدر نكمّل للموافقة. جرّب الدرس مرة ثانية.", "teacher");
    await move(deps, record, (l) => runReady(l, understand.value, exercise, run.points ?? []));
  } catch (error) {
    if (!moneyGone(error)) throw error;
    if (change) record.change = change;
    await stopWith(deps, record, `وقف الدرس: خلصت فلوس الدرس قبل سؤال الفهم (${(error as Error).message})`, "money");
  }
}

/**
 * The exercise from the test the change added, in whatever language the project is written (src/added-tests.ts), when
 * there is one and the teacher could make it. A change that added no test has no exercise: the lesson goes straight on
 * to the understanding question.
 */
async function makeExercise(deps: LessonRunDeps, record: LessonRecord, run: ImplementRun, capUsd: number) {
  const changes: { file: string; base: string; fixed: string }[] = [];
  for (const [file, fixed] of run.files ?? []) {
    if (isTestFile(file)) changes.push({ file, base: (await deps.readBase(record.root!, record.baseCommit!, file)) ?? "", fixed });
  }
  const test = newTestOf(changes);
  if (test === "") return undefined;
  const reply = await ask(deps, record, { kind: "exercise", level: record.lesson.level, test }, capUsd);
  return reply.ok ? reply.value : undefined;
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
      lessonCapUsd(deps.teach.config, record),
    );
    if (again.ok) await move(deps, record, (l) => explainAgain(l, again.value.explanation));
  } catch (error) {
    // Out of money: the learner tries again without a second explanation.
    if (!moneyGone(error)) throw error;
  }
}
