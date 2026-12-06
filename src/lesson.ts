// A lesson of the learning section and the moves between its states (Mentor v1, item M3). Pure: no I/O.
//
// Two rules are held here, so no page or endpoint can get round them:
// - No approval without understanding: `approve` throws unless the lesson holds a correct answer to its
//   understanding question.
// - No answer before the guess: the implement run's steps are kept from the start, but `learnerView` shows none of
//   them, and no correct option of any question, until the learner has answered what it guards.
//
// The states follow docs/design.md, "Mentor v1 design": draft → planned → guessing → watching → your-turn → checking →
// done, with two stops, `stopped` (the lesson's money ran out, or it was cut short) and `not-ready` (the implement run
// ended not ready).
//
// A lesson on the learner's own project (Mentor v2, item N3) has two more states before `planned`: `writing-plan`
// while the crew drafts the plan from the task, and `plan-to-check` until the learner presses OK. A third rule is held
// here: no planning, so no run, before that OK (`planned` refuses), and `changeTask` goes back to `draft`.

export type Level = "beginner" | "junior";

export const LESSON_STATES = [
  "draft",
  "writing-plan",
  "plan-to-check",
  "planned",
  "guessing",
  "watching",
  "your-turn",
  "checking",
  "done",
  "stopped",
  "not-ready",
] as const;
export type LessonState = (typeof LESSON_STATES)[number];

/** States a lesson never leaves. */
export const FINAL_STATES: readonly LessonState[] = ["done", "stopped", "not-ready"];

/**
 * Why a lesson stopped, so its page can say what to do next (Mentor v2, item N8): its money ran out, the plan could
 * not be written, the crew could not build a change, the teacher could not write its question, or the system failed.
 */
export const STOP_KINDS = ["money", "plan", "crew", "teacher", "error"] as const;
export type StopKind = (typeof STOP_KINDS)[number];

/**
 * One of the review's points, as the learner's page shows it (Mentor v2, item N8): how serious, where, and the
 * reviewer's own title for it. Model text: the page shows it as text, never as markup.
 */
export interface ReviewPoint {
  severity: "blocker" | "should-fix" | "nit";
  file: string;
  line: number;
  title: string;
}

/** A question with three options, one of them correct. */
export interface Choice {
  question: string;
  options: string[];
  /** The index of the correct option. Never shown to the learner before they have answered. */
  correct: number;
  /** Why that option is the right one, shown after an answer. */
  why: string;
}

/** The exercise: the line hidden from the new test, and three lines to pick from. */
export interface Exercise {
  /** The test with the hidden line marked, as the learner sees it. */
  code: string;
  options: string[];
  correct: number;
}

export interface Answer {
  picked: number;
  correct: boolean;
  at: string;
}

/** One step of the implement run, as the activity feed gave it, with the teacher's words once it has explained it. */
export interface LessonStep {
  text: string;
  stage?: boolean;
  explanation?: string;
  /** A concept explained when it comes up: "token", "test" and so on. */
  moment?: { concept: string; text: string };
}

/**
 * The plan for a lesson on the learner's own project, as they check it before anything runs (Mentor v2): what the
 * crew will do, the only files it may touch, how we know it is done, and what they should check themselves.
 */
export interface ProjectPlan {
  goal: string;
  files: string[];
  /** Each code check's "why", in the spec writer's words. */
  checks: string[];
  forYou: string[];
  /** Questions only the learner can answer before the plan can run, each with its options. */
  decisions: { question: string; options: string[] }[];
  /** The spec writer's notes for the person checking the plan. */
  notes: string;
  /** Allowed-file entries code took out of the draft (CI, environment, generated files), with why. */
  removed: { entry: string; reason: string }[];
}

export interface Lesson {
  id: string;
  /** The name the learner typed (decision L1). Untrusted text. */
  learner: string;
  level: Level;
  /** The practice bug (practice/lessons.json), or `project:<name>` for a lesson on the learner's own project. */
  bugId: string;
  state: LessonState;
  startedAt: string;
  /** A project lesson's plan, once the crew has drafted it. */
  projectPlan?: ProjectPlan;
  /** When the learner pressed OK on the plan. Until then a project lesson cannot be planned, so nothing runs. */
  planOkAt?: string;
  /** The teacher's explanation of the task. */
  plan?: string;
  guess?: Choice;
  guessAnswer?: Answer;
  /** Every step of the run, kept from the start; shown only after the guess. */
  steps: LessonStep[];
  /**
   * How the implement run ended, once it has: with the review's points, and for a run that is not ready, whether it was
   * the lesson's money that ran short (the review could not be paid for).
   */
  run?: {
    status: "ready" | "not ready";
    why?: string;
    points?: ReviewPoint[];
    outOfMoney?: boolean;
    /** The lesson's money left the implementer no room to read the plan's files, so it changed nothing (counts as outOfMoney). */
    cannotRead?: boolean;
    /** For a run that is not ready: the implementer's own note on what it did and did not do. Model text, shown as text. */
    handoff?: string;
  };
  exercise?: Exercise;
  exerciseAnswers: Answer[];
  understand?: Choice;
  understandAnswers: Answer[];
  /** The teacher's second explanations, one after each wrong understanding answer. */
  again: string[];
  approvedAt?: string;
  /** Why it stopped, in plain words, when its state is `stopped` or `not-ready`. */
  stopReason?: string;
  /** What kind of stop it was, when its state is `stopped`. */
  stopKind?: StopKind;
}

/** A move that the lesson's state does not allow, in plain words. */
export class LessonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LessonError";
  }
}

/** Wrong answers to the exercise after which the lesson moves on anyway, the exercise not proved. */
export const EXERCISE_TRIES = 2;

function must(lesson: Lesson, allowed: readonly LessonState[], move: string): void {
  if (!allowed.includes(lesson.state)) {
    throw new LessonError(`Cannot ${move}: the lesson is ${lesson.state}, and this needs it to be ${allowed.join(" or ")}.`);
  }
}

function checkChoice(choice: { options: string[]; correct: number }, what: string): void {
  if (choice.options.length !== 3) throw new LessonError(`The ${what} needs exactly three options.`);
  if (!Number.isInteger(choice.correct) || choice.correct < 0 || choice.correct > 2) throw new LessonError(`The ${what}'s correct option must be 0, 1 or 2.`);
}

function checkPick(picked: number): void {
  if (!Number.isInteger(picked) || picked < 0 || picked > 2) throw new LessonError("Pick one of the three options.");
}

export function newLesson(id: string, learner: string, level: Level, bugId: string, at: string): Lesson {
  const name = learner.replace(/\s+/g, " ").trim();
  if (name === "") throw new LessonError("A lesson needs the learner's name.");
  if (name.length > 60) throw new LessonError("The learner's name is too long (60 characters at most).");
  if (level !== "beginner" && level !== "junior") throw new LessonError(`"${String(level)}" is not a level.`);
  return { id, learner: name, level, bugId, state: "draft", startedAt: at, steps: [], exerciseAnswers: [], understandAnswers: [], again: [] };
}

/** The crew starts drafting a project lesson's plan from the task. */
export function writingPlan(lesson: Lesson): Lesson {
  must(lesson, ["draft"], "write the plan");
  return { ...lesson, state: "writing-plan" };
}

/** The plan is drafted: the lesson waits for the learner to check it. */
export function planWritten(lesson: Lesson, plan: ProjectPlan): Lesson {
  must(lesson, ["writing-plan"], "show the plan");
  return { ...lesson, state: "plan-to-check", projectPlan: plan };
}

/** The learner pressed OK on the plan. Only now may the lesson be planned and its run start. */
export function okPlan(lesson: Lesson, at: string): Lesson {
  must(lesson, ["plan-to-check"], "OK the plan");
  if (lesson.planOkAt) throw new LessonError("Cannot OK the plan: it is already OK'd.");
  return { ...lesson, planOkAt: at };
}

/** The learner wants to change the task: back to `draft`, the plan dropped (the task itself is kept by the caller). */
export function changeTask(lesson: Lesson): Lesson {
  must(lesson, ["plan-to-check"], "change the task");
  if (lesson.planOkAt) throw new LessonError("Cannot change the task: the plan is already OK'd and the crew has started.");
  const { projectPlan: _, ...rest } = lesson;
  return { ...rest, state: "draft" };
}

/** The teacher has explained the task and written the guess question, from the spec alone. */
export function planned(lesson: Lesson, plan: string, guess: Choice): Lesson {
  must(lesson, ["draft", "plan-to-check"], "plan the lesson");
  if (lesson.state === "plan-to-check" && !lesson.planOkAt) throw new LessonError("Cannot plan the lesson: press OK on the plan first.");
  checkChoice(guess, "guess question");
  return { ...lesson, state: "planned", plan, guess };
}

/** The implement run has started; the learner guesses while it works. */
export function runStarted(lesson: Lesson): Lesson {
  must(lesson, ["planned"], "start the run");
  return { ...lesson, state: "guessing" };
}

/** A step of the run. Kept whether or not the learner has guessed yet; `learnerView` decides what is shown. */
export function addStep(lesson: Lesson, step: LessonStep): Lesson {
  must(lesson, ["guessing", "watching"], "add a step");
  return { ...lesson, steps: [...lesson.steps, step] };
}

/** The teacher's words for the step at `index`. */
export function explainStep(lesson: Lesson, index: number, explanation: string, moment?: LessonStep["moment"]): Lesson {
  must(lesson, ["guessing", "watching", "your-turn", "checking"], "explain a step");
  if (!lesson.steps[index]) throw new LessonError(`There is no step ${index}.`);
  const steps = lesson.steps.map((s, i) => (i === index ? { ...s, explanation, ...(moment ? { moment } : {}) } : s));
  return { ...lesson, steps };
}

/** Where a lesson goes once the learner has guessed and the run has ended. */
function afterRun(lesson: Lesson): Lesson {
  if (!lesson.run) return { ...lesson, state: "watching" };
  if (lesson.run.status === "not ready") return { ...lesson, state: "not-ready", stopReason: lesson.run.why ?? "The change did not pass its checks." };
  return { ...lesson, state: lesson.exercise ? "your-turn" : "checking" };
}

/** The learner's guess. Any option is accepted: it is a guess; whether it was right is kept. */
export function answerGuess(lesson: Lesson, picked: number, at: string): Lesson {
  must(lesson, ["guessing"], "answer the guess");
  checkPick(picked);
  const guessAnswer = { picked, correct: picked === lesson.guess!.correct, at };
  return afterRun({ ...lesson, guessAnswer });
}

/** The implement run ended ready, with the exercise (when the teacher could make one) and the understanding question. */
export function runReady(lesson: Lesson, understand: Choice, exercise?: Exercise, points: ReviewPoint[] = []): Lesson {
  must(lesson, ["guessing", "watching"], "finish the run");
  checkChoice(understand, "understanding question");
  if (exercise) checkChoice(exercise, "exercise");
  const ended: Lesson = { ...lesson, run: { status: "ready", ...(points.length > 0 ? { points } : {}) }, understand, ...(exercise ? { exercise } : {}) };
  // Still guessing: the lesson waits for the guess, and moves on when it comes.
  return lesson.state === "guessing" ? ended : afterRun(ended);
}

/** The implement run ended not ready: why, the review's points, and whether the lesson's money ran short. */
export function runNotReady(
  lesson: Lesson,
  why: string,
  more: { points?: ReviewPoint[]; outOfMoney?: boolean; cannotRead?: boolean; handoff?: string } = {},
): Lesson {
  must(lesson, ["guessing", "watching"], "finish the run");
  const points = more.points ?? [];
  const ended: Lesson = {
    ...lesson,
    run: {
      status: "not ready",
      why,
      ...(points.length > 0 ? { points } : {}),
      ...(more.outOfMoney || more.cannotRead ? { outOfMoney: true } : {}),
      ...(more.cannotRead ? { cannotRead: true } : {}),
      ...(more.handoff ? { handoff: more.handoff } : {}),
    },
  };
  return lesson.state === "guessing" ? ended : afterRun(ended);
}

/** The learner's pick for the exercise. Right: on to the understanding question. Wrong twice: on anyway. */
export function answerExercise(lesson: Lesson, picked: number, at: string): Lesson {
  must(lesson, ["your-turn"], "answer the exercise");
  checkPick(picked);
  const answer = { picked, correct: picked === lesson.exercise!.correct, at };
  const exerciseAnswers = [...lesson.exerciseAnswers, answer];
  const wrong = exerciseAnswers.filter((a) => !a.correct).length;
  const moveOn = answer.correct || wrong >= EXERCISE_TRIES;
  return { ...lesson, exerciseAnswers, ...(moveOn ? { state: "checking" as const } : {}) };
}

/** The learner's answer to the understanding question. A wrong one waits for the teacher's second explanation. */
export function answerUnderstanding(lesson: Lesson, picked: number, at: string): Lesson {
  must(lesson, ["checking"], "answer the understanding question");
  checkPick(picked);
  if (understood(lesson)) throw new LessonError("The understanding question is already answered correctly.");
  return { ...lesson, understandAnswers: [...lesson.understandAnswers, { picked, correct: picked === lesson.understand!.correct, at }] };
}

/** The teacher's second explanation, after a wrong understanding answer. */
export function explainAgain(lesson: Lesson, text: string): Lesson {
  must(lesson, ["checking"], "explain again");
  const last = lesson.understandAnswers.at(-1);
  if (!last || last.correct) throw new LessonError("A second explanation comes only after a wrong answer.");
  return { ...lesson, again: [...lesson.again, text] };
}

/** Whether the learner has answered the understanding question correctly. */
export function understood(lesson: Lesson): boolean {
  return lesson.understandAnswers.some((a) => a.correct);
}

/** The learner approves the change. Only after a correct understanding answer: this is the gate. */
export function approve(lesson: Lesson, at: string): Lesson {
  must(lesson, ["checking"], "approve");
  if (!understood(lesson)) throw new LessonError("Cannot approve yet: answer the understanding question correctly first.");
  return { ...lesson, state: "done", approvedAt: at };
}

/** Stops a lesson that is still going, with why in plain words and what kind of stop it was. */
export function stop(lesson: Lesson, reason: string, kind: StopKind): Lesson {
  if (FINAL_STATES.includes(lesson.state)) throw new LessonError(`Cannot stop: the lesson is already ${lesson.state}.`);
  return { ...lesson, state: "stopped", stopReason: reason, stopKind: kind };
}

/** A question as the learner may see it: its correct option and why only once `revealed`. */
export interface ChoiceView {
  question: string;
  options: string[];
  correct?: number;
  why?: string;
}

function choiceView(choice: Choice, revealed: boolean): ChoiceView {
  return { question: choice.question, options: choice.options, ...(revealed ? { correct: choice.correct, why: choice.why } : {}) };
}

/** What the learner's page may show. Everything the page gets goes through here. */
export interface LearnerView {
  id: string;
  learner: string;
  level: Level;
  bugId: string;
  state: LessonState;
  projectPlan?: ProjectPlan;
  planOkAt?: string;
  plan?: string;
  guess?: ChoiceView;
  guessAnswer?: Answer;
  /** Empty until the learner has guessed. */
  steps: LessonStep[];
  /** How many steps are kept back until the guess, so the page can say the crew is already at work. */
  stepsWaiting: number;
  run?: Lesson["run"];
  exercise?: { code: string; options: string[]; correct?: number };
  exerciseAnswers: Answer[];
  understand?: ChoiceView;
  understandAnswers: Answer[];
  again: string[];
  approvedAt?: string;
  stopReason?: string;
  stopKind?: StopKind;
}

/** Whether the exercise is answered for good: right once, or wrong as often as it allows. Its answer may be shown then. */
export function exerciseOver(lesson: Lesson): boolean {
  return lesson.exerciseAnswers.some((a) => a.correct) || lesson.exerciseAnswers.length >= EXERCISE_TRIES;
}

export function learnerView(lesson: Lesson): LearnerView {
  const guessed = lesson.guessAnswer !== undefined;
  const over = exerciseOver(lesson);
  return {
    id: lesson.id,
    learner: lesson.learner,
    level: lesson.level,
    bugId: lesson.bugId,
    state: lesson.state,
    ...(lesson.projectPlan ? { projectPlan: lesson.projectPlan } : {}),
    ...(lesson.planOkAt ? { planOkAt: lesson.planOkAt } : {}),
    ...(lesson.plan !== undefined ? { plan: lesson.plan } : {}),
    ...(lesson.guess ? { guess: choiceView(lesson.guess, guessed) } : {}),
    ...(lesson.guessAnswer ? { guessAnswer: lesson.guessAnswer } : {}),
    steps: guessed ? lesson.steps : [],
    stepsWaiting: guessed ? 0 : lesson.steps.length,
    // How the run ended is the answer too (a ready change shows where the fix was): kept back until the guess.
    ...(guessed && lesson.run ? { run: lesson.run } : {}),
    ...(guessed && lesson.exercise
      ? { exercise: { code: lesson.exercise.code, options: lesson.exercise.options, ...(over ? { correct: lesson.exercise.correct } : {}) } }
      : {}),
    exerciseAnswers: lesson.exerciseAnswers,
    ...(guessed && lesson.understand ? { understand: choiceView(lesson.understand, understood(lesson)) } : {}),
    understandAnswers: lesson.understandAnswers,
    again: lesson.again,
    ...(lesson.approvedAt ? { approvedAt: lesson.approvedAt } : {}),
    ...(lesson.stopReason ? { stopReason: lesson.stopReason } : {}),
    ...(lesson.stopKind ? { stopKind: lesson.stopKind } : {}),
  };
}
