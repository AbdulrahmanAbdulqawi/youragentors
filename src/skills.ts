// Skills and level in the learning section (Mentor v1, item M9). A skill counts only with its proof: an exercise
// answered correctly, or an understanding question answered correctly, in a lesson the learner approved. Nothing
// else adds one: not a guess (it is only a guess), not a lesson that stopped, not the teacher's say-so.
//
// The level moves from beginner to junior after JUNIOR_AFTER lessons done, each with the understanding question
// answered correctly on the first or second try (decision L4).

import type { Db } from "./db.ts";
import { EXERCISE_TRIES, type Lesson, type Level } from "./lesson.ts";

/** Lessons done well enough before the level moves up (decision L4). */
export const JUNIOR_AFTER = 3;
/** The try on which the understanding answer must be right for a lesson to count towards the level. */
export const UNDERSTOOD_BY_TRY = 2;

/** The skill an exercise proves: picking the line of a test that checks the result. */
export const TEST_SKILL = "اختيار سطر الاختبار اللي يتأكد من النتيجة";

/** The skill each practice bug's understanding question proves. */
export const BUG_SKILLS: Record<string, string> = {
  "booking-date": "فهم ليش صيغة التاريخ تفرق بين نظامين",
  "order-total": "فهم حساب المجموع مع الكمية",
  "opening-hours": "فهم ليش نقارن الأوقات كأرقام مو كنص",
};

export interface ProvedSkill {
  skill: string;
  proofKind: "exercise" | "understanding";
  /** What proves it, in the learner's own lesson: the question and the answer they picked. */
  proof: string;
}

/** The skills a lesson proves. Pure. Only a lesson the learner approved proves anything. */
export function skillsFromLesson(lesson: Lesson): ProvedSkill[] {
  if (lesson.state !== "done") return [];
  const skills: ProvedSkill[] = [];
  const exercise = lesson.exercise;
  const rightPick = lesson.exerciseAnswers.find((a) => a.correct);
  if (exercise && rightPick && lesson.exerciseAnswers.indexOf(rightPick) < EXERCISE_TRIES) {
    skills.push({ skill: TEST_SKILL, proofKind: "exercise", proof: `اختار السطر: ${exercise.options[rightPick.picked]}` });
  }
  const understand = lesson.understand;
  const right = lesson.understandAnswers.find((a) => a.correct);
  const skill = BUG_SKILLS[lesson.bugId];
  if (understand && right && skill) {
    skills.push({ skill, proofKind: "understanding", proof: `${understand.question} ← ${understand.options[right.picked]}` });
  }
  return skills;
}

/** Whether a lesson counts towards the next level: done, and understood on the first or second try. */
export function countsForLevel(lesson: Lesson): boolean {
  if (lesson.state !== "done") return false;
  const firstRight = lesson.understandAnswers.findIndex((a) => a.correct);
  return firstRight >= 0 && firstRight < UNDERSTOOD_BY_TRY;
}

/** A learner's level from their lessons, and how many more lessons move it up. */
export function levelFrom(lessons: readonly Lesson[]): { level: Level; counted: number; toNext: number } {
  const counted = lessons.filter(countsForLevel).length;
  return counted >= JUNIOR_AFTER ? { level: "junior", counted, toNext: 0 } : { level: "beginner", counted, toNext: JUNIOR_AFTER - counted };
}

/** Keeps the skills a lesson proved. Each row carries its proof; a skill with no proof is refused, never kept. */
export async function recordSkills(db: Db, lesson: Lesson): Promise<ProvedSkill[]> {
  const skills = skillsFromLesson(lesson);
  for (const s of skills) {
    if (s.proof.trim() === "") throw new Error(`The skill "${s.skill}" has no proof, so it is not kept.`);
    await db.query(
      `INSERT INTO learner_skills (learner, skill, lesson_id, proof_kind, proof) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (learner, skill, lesson_id) DO NOTHING`,
      [lesson.learner, s.skill, lesson.id, s.proofKind, s.proof],
    );
  }
  return skills;
}

/** A learner's kept skills, each with the lesson that proved it, newest first. */
export async function learnerSkills(db: Db, learner: string): Promise<Array<{ skill: string; lessonId: string; proofKind: string; proof: string; at: string }>> {
  const { rows } = await db.query(
    "SELECT skill, lesson_id, proof_kind, proof, at FROM learner_skills WHERE learner = $1 ORDER BY at DESC",
    [learner],
  );
  return rows.map((r: { skill: string; lesson_id: string; proof_kind: string; proof: string; at: Date | string }) => ({
    skill: r.skill,
    lessonId: r.lesson_id,
    proofKind: r.proof_kind,
    proof: r.proof,
    at: new Date(r.at).toISOString(),
  }));
}
