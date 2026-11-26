import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "./db.ts";
import {
  answerExercise,
  answerGuess,
  answerUnderstanding,
  approve,
  type Choice,
  type Exercise,
  explainAgain,
  type Lesson,
  newLesson,
  planned,
  runReady,
  runStarted,
  stop,
} from "./lesson.ts";
import { BUG_SKILLS, JUNIOR_AFTER, levelFrom, recordSkills, skillsFromLesson, TEST_SKILL } from "./skills.ts";

const AT = "2026-11-25T10:00:00.000Z";
const guess: Choice = { question: "وين؟", options: ["التاريخ", "الزر", "الإنترنت"], correct: 0, why: "شرح." };
const understand: Choice = { question: "ليش كان يفشل؟", options: ["الزر", "التاريخ بصيغة غلط", "الإنترنت"], correct: 1, why: "شرح." };
const exercise: Exercise = { code: "…", options: ['"24/11/2026"', '"2026-11-24"', "x"], correct: 1 };

/** A lesson up to the understanding question, with these exercise picks, and with `guessPick` as the guess. */
function checking(exercisePicks: number[], id = "0123456789ab", guessPick = 0): Lesson {
  let l = answerGuess(runStarted(planned(newLesson(id, "Salem", "beginner", "booking-date", AT), "شرح.", guess)), guessPick, AT);
  l = runReady(l, understand, exercise);
  for (const pick of exercisePicks) l = answerExercise(l, pick, AT);
  return l;
}

/** Answers the understanding question with these picks (a second explanation after each wrong one), then approves. */
function done(l: Lesson, picks: number[]): Lesson {
  for (const pick of picks) {
    l = answerUnderstanding(l, pick, AT);
    if (pick !== understand.correct) l = explainAgain(l, "شرح ثاني.");
  }
  return approve(l, AT);
}

test("an approved lesson proves its skills, each with its proof from the learner's own answers", () => {
  const skills = skillsFromLesson(done(checking([1]), [0, 1]));
  assert.deepEqual(skills.map((s) => [s.skill, s.proofKind]), [[TEST_SKILL, "exercise"], [BUG_SKILLS["booking-date"], "understanding"]]);
  assert.match(skills[0]!.proof, /"2026-11-24"/, "the exercise's proof is the line the learner picked");
  assert.match(skills[1]!.proof, /ليش كان يفشل؟ ← التاريخ بصيغة غلط/, "the understanding proof is the question and the right answer");
});

test("no proof, no skill: an exercise missed twice, a guess, or a lesson not approved proves nothing", () => {
  const missed = skillsFromLesson(done(checking([0, 2]), [1]));
  assert.deepEqual(missed.map((s) => s.proofKind), ["understanding"], "the exercise was missed twice: no test skill");
  // A right guess alone is only a guess.
  const guessedRight = checking([0, 2], "0123456789ac", guess.correct);
  assert.equal(guessedRight.guessAnswer?.correct, true);
  assert.deepEqual(skillsFromLesson(stop(guessedRight, "The money ran out.", "money")), []);
  // Understood but not approved yet, or stopped: nothing.
  assert.deepEqual(skillsFromLesson(answerUnderstanding(checking([1]), 1, AT)), []);
  assert.deepEqual(skillsFromLesson(stop(answerUnderstanding(checking([1]), 1, AT), "The learner left.", "error")), []);
});

test("skills are kept with their proof, one row each, and a lesson without proof keeps nothing", async () => {
  const rows: unknown[][] = [];
  const db = { query: async (sql: string, params: unknown[]) => (sql.includes("INSERT INTO learner_skills") && rows.push(params), { rows: [] }) } as unknown as Db;
  const kept = await recordSkills(db, done(checking([1]), [1]));
  assert.equal(kept.length, 2);
  assert.equal(rows.length, 2);
  for (const [learner, skill, lessonId, kind, proof] of rows) {
    assert.equal(learner, "Salem");
    assert.equal(lessonId, "0123456789ab");
    assert.ok(typeof skill === "string" && skill.length > 0);
    assert.ok(kind === "exercise" || kind === "understanding");
    assert.ok(typeof proof === "string" && proof.trim().length > 0, "every row carries its proof");
  }
  rows.length = 0;
  await recordSkills(db, stop(checking([1]), "x", "error"));
  assert.equal(rows.length, 0, "a stopped lesson keeps nothing");
});

test("the level moves up after three lessons understood on the first or second try, and not before", () => {
  const firstTry = (id: string) => done(checking([1], id), [1]);
  const secondTry = (id: string) => done(checking([1], id), [0, 1]);
  const thirdTry = (id: string) => done(checking([1], id), [0, 2, 1]);
  assert.deepEqual(levelFrom([]), { level: "beginner", counted: 0, toNext: JUNIOR_AFTER });
  assert.deepEqual(levelFrom([firstTry("a00000000001"), secondTry("a00000000002")]), { level: "beginner", counted: 2, toNext: 1 });
  assert.equal(levelFrom([firstTry("a00000000001"), secondTry("a00000000002"), thirdTry("a00000000003")]).level, "beginner", "a third-try answer does not count");
  assert.equal(levelFrom([firstTry("a00000000001"), stop(checking([1], "a00000000004"), "x", "error"), secondTry("a00000000002")]).level, "beginner", "a stopped lesson does not count");
  assert.deepEqual(levelFrom([firstTry("a00000000001"), secondTry("a00000000002"), firstTry("a00000000005")]), { level: "junior", counted: 3, toNext: 0 });
});
