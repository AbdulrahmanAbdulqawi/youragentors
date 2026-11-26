// The screen's learning API (Mentor v1, item M7), behind the screen's own sign-in (decision L1). It starts lessons,
// takes the learner's answers and returns each lesson as `learnerView` shows it: the order of the lesson and the gate
// are held by src/lesson.ts on the server, so no page can get round them.
//
// Each lesson is kept as one JSON file under .cache/lessons/ through the screen's job store, after every change. When
// the screen starts, a lesson that was cut off in its run carries on from its saved step (src/lesson-run.ts).

import { randomBytes } from "node:crypto";
import path from "node:path";
import type { CallModel } from "./agent.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { baseFileReader } from "./edits.ts";
import { loadJobs, saveJob, type StoredJob } from "./job-store.ts";
import { FINAL_STATES, type LearnerView, learnerView, LessonError, type Level, stop } from "./lesson.ts";
import { answer, carryOn, type ImplementArgs, type ImplementRun, implementWithPipeline, lessonCapUsd, type LessonRecord, type LessonRunDeps, startLesson } from "./lesson-run.ts";
import { copyPractice, loadPracticeBugs, PRACTICE_COPIES, type PracticeBug, removeOldCopies } from "./practice.ts";
import { learnerSkills, levelFrom, recordSkills, skillsFromLesson } from "./skills.ts";

/** Where lessons are kept, in DevCrew's git-ignored folder. */
export const LESSONS_DIR = path.join(".cache", "lessons");

/** A lesson as the job store keeps it. */
interface StoredLesson extends StoredJob {
  record: LessonRecord;
}

export interface LearnDeps {
  db: Db;
  /** The settings as they are now: the Settings page may change a limit. */
  config: () => Config;
  callModel: CallModel;
  /** Reads JSON from a request body (the screen's own reader). The request is the screen's, passed through untouched: this file uses no network itself. */
  readJson: (request: unknown) => Promise<Record<string, unknown>>;
  lessonsDir?: string;
  practiceCopies?: string;
  /** How a lesson's implement run is made; the real pipeline unless a test gives a fake. */
  implement?: (args: ImplementArgs) => Promise<ImplementRun>;
}

/** A refusal for the page: its status and its message, in plain words. */
export class LearnError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface LearnRoute {
  method: "GET" | "POST";
  pattern: RegExp;
  run: (match: RegExpMatchArray, request: unknown, url: URL) => Promise<unknown>;
}

/** What the page gets for a lesson: what the learner may see, the money, and the bug's title. */
export type LessonView = LearnerView & {
  spentUsd: number;
  capUsd: number;
  bug: { title: string; difficulty: number };
  /** The skills this lesson proved, once it is done (src/skills.ts). */
  skills: Array<{ skill: string; proofKind: string }>;
  /** The learner's level from all their lessons, and how many more lessons move it up (decision L4). */
  progress: { level: Level; counted: number; toNext: number };
};

const LEVELS: readonly Level[] = ["beginner", "junior"];

export function createLearnApi(deps: LearnDeps): { routes: LearnRoute[]; ready: Promise<void> } {
  const lessonsDir = deps.lessonsDir ?? LESSONS_DIR;
  const copies = deps.practiceCopies ?? PRACTICE_COPIES;
  const lessons = new Map<string, StoredLesson>();
  let bugs: Promise<PracticeBug[]> | undefined;
  const practiceBugs = () => (bugs ??= loadPracticeBugs());

  const keep = async (stored: StoredLesson) => {
    stored.state = FINAL_STATES.includes(stored.record.lesson.state) ? "done" : "running";
    stored.message = stored.record.lesson.state;
    await saveJob(lessonsDir, stored);
  };

  async function runDeps(stored: StoredLesson): Promise<LessonRunDeps> {
    const config = deps.config();
    return {
      teach: { db: deps.db, config, callModel: deps.callModel },
      bugs: await practiceBugs(),
      copy: (id) => copyPractice(id, copies),
      readBase: async (root, baseCommit, file) => {
        const found = await baseFileReader(root, baseCommit)(file);
        return "text" in found ? found.text : undefined;
      },
      implement: deps.implement ?? implementWithPipeline({ db: deps.db, config, callModel: deps.callModel }),
      // The record the runner saves is the lesson's: kept on the stored lesson first, as the very first save of a new
      // lesson comes before startLesson has returned it.
      save: (record) => {
        stored.record = record;
        return keep(stored);
      },
      now: () => new Date().toISOString(),
    };
  }

  /** A lesson's run that ended in a fault, not a refusal: the lesson stops, saying so, and the fault is logged. */
  const whenFailed = (stored: StoredLesson) => async (error: unknown) => {
    console.error(`[learn] lesson ${stored.id}:`, error);
    if (!FINAL_STATES.includes(stored.record.lesson.state)) {
      stored.record.lesson = stop(stored.record.lesson, "وقف الدرس بسبب خطأ في النظام. جرّب تبدأ درس جديد.");
      await keep(stored).catch(() => {});
    }
  };

  // Lessons from before a restart come back; one cut off in its run carries on. Old practice copies are cleared.
  const ready = (async () => {
    for (const stored of await loadJobs<StoredLesson>(lessonsDir)) {
      if (!stored.record?.lesson) continue;
      lessons.set(stored.id, stored);
      if (stored.cutOff && !FINAL_STATES.includes(stored.record.lesson.state)) {
        delete stored.cutOff;
        carryOn(await runDeps(stored), stored.record).catch(whenFailed(stored));
      }
    }
    await removeOldCopies(copies).catch((error: unknown) => console.error(`[learn] could not clear old practice copies: ${(error as Error).message}`));
  })();

  async function view(stored: StoredLesson): Promise<LessonView> {
    const bug = (await practiceBugs()).find((b) => b.id === stored.record.lesson.bugId);
    return {
      ...learnerView(stored.record.lesson),
      spentUsd: stored.record.spentUsd,
      capUsd: lessonCapUsd(deps.config(), stored.record),
      bug: { title: bug?.title ?? stored.record.lesson.bugId, difficulty: bug?.difficulty ?? 0 },
      skills: skillsFromLesson(stored.record.lesson).map((s) => ({ skill: s.skill, proofKind: s.proofKind })),
      progress: levelFrom(lessonsOf(stored.record.lesson.learner)),
    };
  }

  /** A learner's lessons, by the name they typed (decision L1). */
  const lessonsOf = (learner: string) => [...lessons.values()].map((s) => s.record.lesson).filter((l) => l.learner === learner);

  async function lesson(id: string): Promise<StoredLesson> {
    await ready;
    const stored = lessons.get(id);
    if (!stored) throw new LearnError(404, "There is no such lesson.");
    return stored;
  }

  const picked = (body: Record<string, unknown>): number => {
    const value = body.picked;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2) throw new LearnError(400, "Pick one of the three options.");
    return value;
  };

  const routes: LearnRoute[] = [
    {
      method: "GET",
      pattern: /^\/api\/learn\/bugs$/,
      run: async () => ({
        bugs: (await practiceBugs()).map((b) => ({ id: b.id, difficulty: b.difficulty, title: b.title })),
        capUsd: deps.config().budget.maxUsdPerLesson,
      }),
    },
    {
      // A learner's lessons, newest first: what the learning page lists. The name is the one they typed (L1).
      method: "GET",
      pattern: /^\/api\/learn\/lessons$/,
      run: async (_match, _request, url) => {
        await ready;
        const learner = (url.searchParams.get("learner") ?? "").replace(/\s+/g, " ").trim();
        const list = [...lessons.values()]
          .filter((s) => learner === "" || s.record.lesson.learner === learner)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        return { lessons: await Promise.all(list.map(async (s) => ({ id: s.id, learner: s.record.lesson.learner, state: s.record.lesson.state, startedAt: s.startedAt, bug: (await view(s)).bug }))) };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/learn\/lessons$/,
      run: async (_match, request) => {
        await ready;
        const body = await deps.readJson(request);
        const { learner, level, bugId } = body;
        if (typeof learner !== "string") throw new LearnError(400, "Type your name to start a lesson.");
        if (typeof level !== "string" || !LEVELS.includes(level as Level)) throw new LearnError(400, "Pick a level: beginner or junior.");
        if (typeof bugId !== "string" || !(await practiceBugs()).some((b) => b.id === bugId)) throw new LearnError(400, "Pick one of the practice lessons.");
        const id = randomBytes(6).toString("hex");
        const now = new Date().toISOString();
        const stored = { id, state: "running", message: "draft", startedAt: now } as StoredLesson;
        const run = await runDeps(stored);
        try {
          const started = await startLesson(run, { id, learner, level: level as Level, bugId });
          stored.record = started.record;
          lessons.set(id, stored);
          await keep(stored);
          started.done.catch(whenFailed(stored));
        } catch (error) {
          if (error instanceof LessonError) throw new LearnError(400, error.message);
          throw error;
        }
        return view(stored);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})$/,
      run: async (match) => view(await lesson(match[1]!)),
    },
    {
      // The learner's answers and the approval. The lesson's state decides what is allowed: a refusal is a 409.
      method: "POST",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/(guess|exercise|understand|approve)$/,
      run: async (match, request) => {
        const stored = await lesson(match[1]!);
        const body = await deps.readJson(request);
        const kind = match[2] as "guess" | "exercise" | "understand" | "approve";
        try {
          await answer(await runDeps(stored), stored.record, kind === "approve" ? { kind } : { kind, picked: picked(body) });
        } catch (error) {
          if (error instanceof LessonError) throw new LearnError(409, error.message);
          throw error;
        }
        // Approved: the skills it proved are kept, each with its proof (item M9).
        if (kind === "approve") await recordSkills(deps.db, stored.record.lesson);
        return view(stored);
      },
    },
    {
      // A learner's level and kept skills, each with the lesson that proved it.
      method: "GET",
      pattern: /^\/api\/learn\/progress$/,
      run: async (_match, _request, url) => {
        await ready;
        const learner = (url.searchParams.get("learner") ?? "").replace(/\s+/g, " ").trim();
        if (learner === "") throw new LearnError(400, "Say whose progress: ?learner=<name>.");
        return { learner, ...levelFrom(lessonsOf(learner)), skills: await learnerSkills(deps.db, learner) };
      },
    },
  ];
  return { routes, ready };
}
