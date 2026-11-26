import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addStep,
  answerExercise,
  answerGuess,
  answerUnderstanding,
  approve,
  changeTask,
  type Choice,
  type Exercise,
  explainAgain,
  explainStep,
  type Lesson,
  LESSON_STATES,
  LessonError,
  learnerView,
  newLesson,
  okPlan,
  planned,
  planWritten,
  type ProjectPlan,
  runNotReady,
  runReady,
  runStarted,
  stop,
  writingPlan,
} from "./lesson.ts";

const AT = "2026-11-24T12:00:00.000Z";

const guess: Choice = { question: "وين تتوقّع المشكلة؟", options: ["في شكل الزر", "في الاتصال", "في صيغة التاريخ"], correct: 2, why: "التاريخ ينرسل كما انكتب." };
const understand: Choice = { question: "ليش كان الحجز يفشل؟", options: ["الزر", "التاريخ بصيغة ما يفهمها النظام", "الإنترنت"], correct: 1, why: "النظام يتوقع سنة-شهر-يوم." };
const exercise: Exercise = { code: "assert.equal(booking.date, ____);", options: ['"24/11/2026"', '"2026-11-24"', "booking.date"], correct: 1 };

const draft = () => newLesson("0123456789ab", "  Salem  ", "beginner", "booking-date", AT);
const guessing = () => runStarted(planned(draft(), "نصلّح التاريخ.", guess));
const watching = () => answerGuess(guessing(), 0, AT);
const yourTurn = () => runReady(watching(), understand, exercise);
const checking = () => answerExercise(yourTurn(), exercise.correct, AT);

const projectPlan: ProjectPlan = {
  goal: "Refuse a registration once the event's day is over.",
  files: ["src/register.js", "test/register.test.js"],
  checks: ["a test registers for a past event"],
  forYou: ["The event page still shows the form."],
  decisions: [],
  notes: "",
  removed: [],
};
const projectDraft = () => newLesson("0123456789ac", "Salem", "junior", "project:shop", AT);
const planToCheck = () => planWritten(writingPlan(projectDraft()), projectPlan);

/** A lesson in each state, reached only through the moves. */
function inEveryState(): Record<Lesson["state"], Lesson> {
  return {
    draft: draft(),
    "writing-plan": writingPlan(projectDraft()),
    "plan-to-check": planToCheck(),
    planned: planned(draft(), "نصلّح التاريخ.", guess),
    guessing: guessing(),
    watching: watching(),
    "your-turn": yourTurn(),
    checking: checking(),
    done: approve(answerUnderstanding(checking(), understand.correct, AT), AT),
    stopped: stop(watching(), "The lesson's money ran out.", "money"),
    "not-ready": runNotReady(watching(), "The tests failed."),
  };
}

test("a lesson can be reached in every state, each through the moves", () => {
  const lessons = inEveryState();
  for (const state of LESSON_STATES) assert.equal(lessons[state].state, state);
});

test("a project lesson cannot be planned, so no run can start, before the learner presses OK on the plan", () => {
  // Every state but the two that may plan refuses it; plan-to-check refuses it until the OK.
  for (const [state, lesson] of Object.entries(inEveryState())) {
    if (state === "draft") continue;
    assert.throws(() => planned(lesson, "نصلّح.", guess), LessonError, `planning must be refused when the lesson is ${state}`);
  }
  assert.throws(() => planned(planToCheck(), "نصلّح.", guess), /press OK on the plan first/);
  assert.throws(() => runStarted(planToCheck()), LessonError);
  const ok = okPlan(planToCheck(), AT);
  assert.equal(ok.state, "plan-to-check");
  assert.equal(ok.planOkAt, AT);
  assert.throws(() => okPlan(ok, AT), /already OK'd/);
  assert.equal(planned(ok, "نصلّح.", guess).state, "planned");
  // The page sees the plan, and whether it is OK'd.
  assert.deepEqual(learnerView(planToCheck()).projectPlan, projectPlan);
  assert.equal(learnerView(ok).planOkAt, AT);
});

test("changing the task goes back to draft without the plan, and only before the OK", () => {
  const back = changeTask(planToCheck());
  assert.equal(back.state, "draft");
  assert.equal(back.projectPlan, undefined);
  assert.equal(writingPlan(back).state, "writing-plan", "a new plan can be drafted");
  assert.throws(() => changeTask(okPlan(planToCheck(), AT)), /already OK'd/);
  assert.throws(() => changeTask(draft()), LessonError);
});

test("approve is refused in every state but one, and there only after a correct understanding answer", () => {
  for (const [state, lesson] of Object.entries(inEveryState())) {
    if (state === "checking") continue;
    assert.throws(() => approve(lesson, AT), LessonError, `approve must be refused when the lesson is ${state}`);
  }
  // Checking, with no answer, then with wrong answers only: still refused.
  let lesson = checking();
  assert.throws(() => approve(lesson, AT), /answer the understanding question correctly first/);
  lesson = answerUnderstanding(lesson, 0, AT);
  lesson = explainAgain(lesson, "شرح ثاني.");
  lesson = answerUnderstanding(lesson, 2, AT);
  assert.throws(() => approve(lesson, AT), /answer the understanding question correctly first/);
  // The correct answer opens the gate.
  lesson = answerUnderstanding(lesson, understand.correct, AT);
  const done = approve(lesson, AT);
  assert.equal(done.state, "done");
  assert.equal(done.approvedAt, AT);
});

test("nothing from the run is shown before the guess: no step, no result, no correct option", () => {
  let lesson = guessing();
  lesson = addStep(lesson, { text: "Read src/booking.js", stage: false });
  lesson = addStep(lesson, { text: "Changed src/booking.js" });
  lesson = explainStep(lesson, 1, "غيّر طريقة كتابة التاريخ.");
  lesson = runReady(lesson, understand, exercise);
  assert.equal(lesson.state, "guessing", "a run that ends before the guess waits for it");

  const before = learnerView(lesson);
  assert.deepEqual(before.steps, []);
  assert.equal(before.stepsWaiting, 2);
  assert.equal(before.run, undefined);
  assert.equal(before.exercise, undefined);
  assert.equal(before.understand, undefined);
  assert.equal(before.guess?.correct, undefined);
  assert.equal(before.guess?.why, undefined);
  assert.ok(!JSON.stringify(before).includes("Changed src/booking.js"), "no step text anywhere in the view");

  const after = learnerView(answerGuess(lesson, 1, AT));
  assert.equal(after.state, "your-turn", "the run had ended, so the guess leads straight to the exercise");
  assert.equal(after.steps.length, 2);
  assert.equal(after.stepsWaiting, 0);
  assert.equal(after.guess?.correct, guess.correct, "the guess's answer is shown once guessed");
  assert.equal(after.guessAnswer?.correct, false);
});

test("a run still working when the guess comes is watched, then leads to the exercise", () => {
  let lesson = answerGuess(guessing(), guess.correct, AT);
  assert.equal(lesson.state, "watching");
  assert.equal(lesson.guessAnswer?.correct, true);
  lesson = addStep(lesson, { text: "Ran the tests" });
  assert.equal(learnerView(lesson).steps.length, 1);
  assert.equal(runReady(lesson, understand, exercise).state, "your-turn");
  assert.equal(runReady(lesson, understand).state, "checking", "without an exercise the lesson goes to the question");
});

test("a run that ends not ready stops the lesson with why, after the guess", () => {
  const waiting = runNotReady(guessing(), "The tests failed.");
  assert.equal(waiting.state, "guessing");
  const stopped = answerGuess(waiting, 0, AT);
  assert.equal(stopped.state, "not-ready");
  assert.equal(stopped.stopReason, "The tests failed.");
  assert.equal(runNotReady(watching(), "No change was made.").state, "not-ready");
});

test("the exercise: a right pick moves on, one wrong pick does not, two wrong picks move on anyway", () => {
  assert.equal(answerExercise(yourTurn(), exercise.correct, AT).state, "checking");
  const once = answerExercise(yourTurn(), 0, AT);
  assert.equal(once.state, "your-turn");
  assert.equal(learnerView(once).exercise?.correct, undefined, "the right line stays hidden while the learner can still try");
  const twice = answerExercise(once, 2, AT);
  assert.equal(twice.state, "checking");
  assert.equal(learnerView(twice).exercise?.correct, exercise.correct, "shown once the exercise is over");
  assert.deepEqual(twice.exerciseAnswers.map((a) => a.correct), [false, false]);
});

test("the understanding question's answer stays hidden until it is answered correctly", () => {
  let lesson = checking();
  assert.equal(learnerView(lesson).understand?.correct, undefined);
  lesson = answerUnderstanding(lesson, 0, AT);
  assert.equal(learnerView(lesson).understand?.correct, undefined, "a wrong answer does not reveal the right one");
  assert.throws(() => explainAgain(checking(), "x"), /only after a wrong answer/);
  lesson = explainAgain(lesson, "شرح بطريقة ثانية.");
  lesson = answerUnderstanding(lesson, understand.correct, AT);
  const view = learnerView(lesson);
  assert.equal(view.understand?.correct, understand.correct);
  assert.deepEqual(view.again, ["شرح بطريقة ثانية."]);
  assert.throws(() => answerUnderstanding(lesson, 0, AT), /already answered correctly/);
  assert.throws(() => explainAgain(lesson, "x"), /only after a wrong answer/);
});

test("moves out of order are refused with the state in plain words", () => {
  assert.throws(() => answerGuess(draft(), 0, AT), /Cannot answer the guess: the lesson is draft/);
  assert.throws(() => addStep(planned(draft(), "x", guess), { text: "x" }), /Cannot add a step/);
  assert.throws(() => answerExercise(watching(), 0, AT), /Cannot answer the exercise/);
  assert.throws(() => answerUnderstanding(yourTurn(), 1, AT), /Cannot answer the understanding question/);
  assert.throws(() => runReady(checking(), understand), /Cannot finish the run/);
  assert.throws(() => answerGuess(guessing(), 3, AT), /Pick one of the three options/);
  assert.throws(() => answerGuess(guessing(), 1.5, AT), /Pick one of the three options/);
});

test("a lesson can be stopped while it is going, never once it has ended", () => {
  for (const [state, lesson] of Object.entries(inEveryState())) {
    if (["done", "stopped", "not-ready"].includes(state)) assert.throws(() => stop(lesson, "x", "error"), /already/);
    else assert.equal(stop(lesson, "The lesson's money ran out.", "money").state, "stopped");
  }
});

test("a lesson needs a learner's name, a real level and questions with three options", () => {
  assert.equal(draft().learner, "Salem", "spaces around the name are trimmed");
  assert.throws(() => newLesson("0123456789ab", "   ", "beginner", "booking-date", AT), /learner's name/);
  assert.throws(() => newLesson("0123456789ab", "x".repeat(61), "beginner", "booking-date", AT), /too long/);
  assert.throws(() => newLesson("0123456789ab", "Salem", "expert" as "junior", "booking-date", AT), /not a level/);
  assert.throws(() => planned(draft(), "x", { ...guess, options: ["a", "b"] }), /exactly three options/);
  assert.throws(() => planned(draft(), "x", { ...guess, correct: 3 }), /must be 0, 1 or 2/);
  assert.throws(() => runReady(watching(), { ...understand, correct: -1 }), /must be 0, 1 or 2/);
});
