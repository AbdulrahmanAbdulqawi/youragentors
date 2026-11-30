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
import { exerciseOver, FINAL_STATES, type Lesson, type LearnerView, learnerView, LessonError, type Level, stop } from "./lesson.ts";
import {
  answer,
  carryOn,
  changeTheTask,
  type ImplementArgs,
  type ImplementRun,
  implementWithPipeline,
  lessonCapUsd,
  type LessonRecord,
  type LessonRunDeps,
  okThePlan,
  specWriterForLessons,
  startLesson,
  startProjectLesson,
  type WritePlanArgs,
  type WrittenPlan,
} from "./lesson-run.ts";
import { lessonProposalFiles } from "./lesson-proposal.ts";
import { branchesOf, filesAt, listProjects, projectSource, projectsIn, SourceError } from "./lesson-source.ts";
import { copyPractice, loadPracticeBugs, PRACTICE_COPIES, type PracticeBug, removeOldCopies } from "./practice.ts";
import { fetchPrBranch, type PrBranchOptions } from "./pr-branch.ts";
import { ownerKey, type Who } from "./people.ts";
import { saveProposal } from "./proposals.ts";
import { learnerSkills, levelFrom, recordSkills, skillsFromLesson } from "./skills.ts";
import { allowsFile, SpecError } from "./spec.ts";
import { HIDDEN_LINE } from "./teacher.ts";

/** Where lessons are kept, in DevCrew's git-ignored folder. */
export const LESSONS_DIR = path.join(".cache", "lessons");

/** A lesson as the job store keeps it. */
interface StoredLesson extends StoredJob {
  record: LessonRecord;
  /** Whose lesson it is (G5): ownerKey of who started it. Lessons from before sign-in with GitHub have none: the owner's. */
  owner?: string;
}

/**
 * The learner a lesson and its skills are kept under (G5): a person who signed in with GitHub is their GitHub id, never
 * a typed name, so nobody can take their skills by typing it; the owner types a name, as before (decision L1), which
 * may not look like a person's.
 */
function learnerFor(who: Who, typed: unknown): string {
  if (who.kind === "person") return ownerKey(who);
  if (typeof typed !== "string") throw new LearnError(400, "Type your name to start a lesson.");
  if (/^\s*github:/i.test(typed)) throw new LearnError(400, "A learner's name cannot start with github:.");
  return typed;
}

export interface LearnDeps {
  db: Db;
  /** The settings as they are now: the Settings page may change a limit. */
  config: () => Config;
  /** The CallModel for work done for an owner key (src/person-money.ts): a lesson spends its owner's money (D19, G6). */
  callModelFor: (owner: string) => CallModel;
  /** Reads JSON from a request body (the screen's own reader). The request is the screen's, passed through untouched: this file uses no network itself. */
  readJson: (request: unknown) => Promise<Record<string, unknown>>;
  lessonsDir?: string;
  practiceCopies?: string;
  /** Where the Implement page keeps its proposals: a finished lesson on a project can be sent there. Defaults to proposals/. */
  proposalsDir?: string;
  /** Where DevCrew keeps its copies of its pull requests' branches, for a lesson that starts from one; tests give their own. */
  prBranches?: PrBranchOptions;
  /** How a lesson's implement run is made; the real pipeline unless a test gives a fake. */
  implement?: (args: ImplementArgs) => Promise<ImplementRun>;
  /** How a project lesson's plan is drafted; the real spec writer unless a test gives a fake. */
  writePlan?: (args: WritePlanArgs) => Promise<WrittenPlan>;
  /** Whether a project is who's (G5): a lesson starts only on one's own project. */
  isMine: (who: Who, project: string) => Promise<boolean>;
}

/** The parts of a unified patch, one per file it changes, as the code panel shows them. */
export function patchByFile(patch: string): { file: string; diff: string }[] {
  return patch
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((diff) => {
      const after = /^\+\+\+ b\/(.+)$/m.exec(diff)?.[1] ?? /^diff --git a\/.+ b\/(.+)$/m.exec(diff)?.[1] ?? "";
      return { file: after.trim(), diff: diff.trimEnd() };
    });
}

/**
 * The crew's code as the code panel may show it now: while the exercise is open, the line it hides is shown as the
 * marker, in the diffs and in the files alike, so the panel never gives the answer away. `diff` for unified diff text,
 * whose lines start with a mark (+, - or a space).
 */
export function hideAnswer(lesson: Lesson, text: string, diff = false): string {
  if (!lesson.exercise || exerciseOver(lesson)) return text;
  const line = lesson.exercise.options[lesson.exercise.correct]!.trim();
  return text
    .split("\n")
    .map((l) => {
      const mark = diff && /^[+\- ]/.test(l) ? l[0]! : "";
      const body = l.slice(mark.length);
      if (body.trim() !== line) return l;
      return `${mark}${/^\s*/.exec(body)![0]}${HIDDEN_LINE}`;
    })
    .join("\n");
}

/** A path the code panel may be asked for: relative, forward slashes, no way out of the project. */
const SAFE_PATH = /^(?![/\\])(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*[\\\0:])[^\s].{0,400}$/;

/** A refusal for the page: its status and its message, in plain words. */
export class LearnError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A lesson route (G5): like the screen's, it says whose it is, and gets who asks. */
export interface LearnRoute {
  method: "GET" | "POST";
  pattern: RegExp;
  whose: "owner-only" | "theirs";
  run: (match: RegExpMatchArray, request: unknown, url: URL, who: Who) => Promise<unknown>;
}

/** What the page gets for a lesson: what the learner may see, the money, and the bug's title. */
export type LessonView = LearnerView & {
  spentUsd: number;
  capUsd: number;
  bug: { title: string; difficulty: number };
  /** For a lesson on the learner's own project: which project, branch and commit, and the task as they typed it. */
  project?: { name: string; branch: string; commit: string; ticket: string };
  /**
   * For a project lesson, once it is done: the parts of the project the learner now knows (decision N-D5), the folders
   * of the files changed in every lesson they approved on this project, with how many lessons met each.
   */
  knownParts?: Array<{ folder: string; lessons: number }>;
  /** The proposal on the Implement page this lesson became, once the learner sent it. */
  proposal?: { id: string };
  /** The skills this lesson proved, once it is done (src/skills.ts). */
  skills: Array<{ skill: string; proofKind: string }>;
  /** The learner's level from all their lessons, and how many more lessons move it up (decision L4). */
  progress: { level: Level; counted: number; toNext: number };
};

const LEVELS: readonly Level[] = ["beginner", "junior"];

export function createLearnApi(deps: LearnDeps): { routes: LearnRoute[]; ready: Promise<void> } {
  const lessonsDir = deps.lessonsDir ?? LESSONS_DIR;
  const copies = deps.practiceCopies ?? PRACTICE_COPIES;
  const proposalsDir = deps.proposalsDir ?? "proposals";
  const lessons = new Map<string, StoredLesson>();
  /** Lessons being sent to the Implement page right now: a second press while one is saving is refused. */
  const sending = new Set<string>();
  let bugs: Promise<PracticeBug[]> | undefined;
  const practiceBugs = () => (bugs ??= loadPracticeBugs());

  const keep = async (stored: StoredLesson) => {
    stored.state = FINAL_STATES.includes(stored.record.lesson.state) ? "done" : "running";
    stored.message = stored.record.lesson.state;
    await saveJob(lessonsDir, stored);
  };

  async function runDeps(stored: StoredLesson): Promise<LessonRunDeps> {
    const config = deps.config();
    // Whose money the lesson's teacher, plan and crew spend: its owner's (G6).
    const callModel = deps.callModelFor(stored.owner ?? "owner");
    return {
      teach: { db: deps.db, config, callModel },
      bugs: await practiceBugs(),
      copy: (id) => copyPractice(id, copies),
      readBase: async (root, baseCommit, file) => {
        const found = await baseFileReader(root, baseCommit)(file);
        return "text" in found ? found.text : undefined;
      },
      implement: deps.implement ?? implementWithPipeline({ db: deps.db, config, callModel }),
      writePlan: deps.writePlan ?? specWriterForLessons({ db: deps.db, config, callModel }),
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
      stored.record.lesson = stop(stored.record.lesson, "وقف الدرس بسبب خطأ في النظام. جرّب تبدأ درس جديد.", "error");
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
    const source = stored.record.project?.source;
    return {
      ...learnerView(stored.record.lesson),
      spentUsd: stored.record.spentUsd,
      capUsd: lessonCapUsd(deps.config(), stored.record),
      // A project lesson is titled by its task's first line, as the learner wrote it.
      bug: { title: bug?.title ?? source?.ticket.split("\n")[0]!.slice(0, 120) ?? stored.record.lesson.bugId, difficulty: bug?.difficulty ?? 0 },
      ...(source ? { project: { name: source.project, branch: source.branch, commit: source.baseCommit, ticket: source.ticket } } : {}),
      ...(source && stored.record.lesson.state === "done" ? { knownParts: knownParts(stored.record.lesson.learner, source.project) } : {}),
      ...(stored.record.sentAs ? { proposal: { id: stored.record.sentAs } } : {}),
      skills: skillsFromLesson(stored.record.lesson).map((s) => ({ skill: s.skill, proofKind: s.proofKind })),
      progress: levelFrom(lessonsOf(stored.record.lesson.learner)),
    };
  }

  /** The folders a learner met in the lessons they approved on a project, the most met first (decision N-D5). */
  const knownParts = (learner: string, project: string) => {
    const met = new Map<string, number>();
    for (const { record } of lessons.values()) {
      if (record.lesson.learner !== learner || record.lesson.state !== "done" || record.project?.source.project !== project || !record.change) continue;
      const folders = new Set(Object.keys(record.change.files).map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "(top folder)")));
      for (const folder of folders) met.set(folder, (met.get(folder) ?? 0) + 1);
    }
    return [...met].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([folder, n]) => ({ folder, lessons: n }));
  };

  /** A learner's lessons, by the name they typed (decision L1). */
  const lessonsOf = (learner: string) => [...lessons.values()].map((s) => s.record.lesson).filter((l) => l.learner === learner);

  /** Whether a lesson is who's (G5). */
  const lessonIsMine = (stored: StoredLesson, who: Who) => (stored.owner ?? "owner") === ownerKey(who);

  /** One of who's lessons; another person's answers as if it did not exist (G5). */
  async function lesson(id: string, who: Who): Promise<StoredLesson> {
    await ready;
    const stored = lessons.get(id);
    if (!stored || !lessonIsMine(stored, who)) throw new LearnError(404, "There is no such lesson.");
    return stored;
  }

  const picked = (body: Record<string, unknown>): number => {
    const value = body.picked;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2) throw new LearnError(400, "Pick one of the three options.");
    return value;
  };

  /** A refusal from the lesson rules, the task or the plan, as the page should get it. */
  const refusal = (error: unknown): never => {
    if (error instanceof SourceError) throw new LearnError(400, error.message);
    if (error instanceof LessonError || error instanceof SpecError) throw new LearnError(409, error.message);
    throw error;
  };

  const routes: LearnRoute[] = [
    {
      // The projects on the Projects page and their branches: what a lesson on your own project can start from.
      method: "GET",
      pattern: /^\/api\/learn\/projects$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => ({
        projects: await Promise.all(
          (await listProjects(deps.db)).filter((p) => p.name).map(async (p) => ((await deps.isMine(who, p.name)) ? { name: p.name, branches: await branchesOf(p.root) } : undefined)),
        ).then((all) => all.filter((p) => p !== undefined)),
        capUsd: deps.config().budget.maxUsdPerProjectLesson,
      }),
    },
    {
      method: "GET",
      pattern: /^\/api\/learn\/bugs$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => ({
        bugs: (await practiceBugs()).map((b) => ({ id: b.id, difficulty: b.difficulty, title: b.title })),
        capUsd: deps.config().budget.maxUsdPerLesson,
      }),
    },
    {
      // A learner's lessons, newest first: what the learning page lists. The name is the one they typed (L1).
      method: "GET",
      pattern: /^\/api\/learn\/lessons$/,
      whose: "theirs",
      run: async (_match, _request, url, who) => {
        await ready;
        const learner = who.kind === "person" ? ownerKey(who) : (url.searchParams.get("learner") ?? "").replace(/\s+/g, " ").trim();
        const list = [...lessons.values()]
          .filter((s) => lessonIsMine(s, who) && (learner === "" || s.record.lesson.learner === learner))
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        return { lessons: await Promise.all(list.map(async (s) => ({ id: s.id, learner: s.record.lesson.learner, state: s.record.lesson.state, startedAt: s.startedAt, bug: (await view(s)).bug }))) };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/learn\/lessons$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        await ready;
        const body = await deps.readJson(request);
        const { level, bugId } = body;
        const learner = learnerFor(who, body.learner);
        if (typeof level !== "string" || !LEVELS.includes(level as Level)) throw new LearnError(400, "Pick a level: beginner or junior.");
        const id = randomBytes(6).toString("hex");
        const now = new Date().toISOString();
        const stored = { id, state: "running", message: "draft", startedAt: now, owner: ownerKey(who) } as StoredLesson;

        // A lesson on the learner's own project (Mentor v2): a project on the Projects page, a branch and a task. The
        // crew drafts the plan in the background; nothing else runs before the learner's OK.
        if (body.project !== undefined) {
          if (typeof body.project !== "string" || !(await deps.isMine(who, body.project))) {
            throw new LearnError(404, `There is no project called "${String(body.project).slice(0, 100)}".`);
          }
          if (who.kind === "person" && typeof body.branch === "string" && body.branch.startsWith("devcrew/")) {
            throw new LearnError(403, "A lesson on a pull request's branch needs your own GitHub access, which is not ready on this screen yet.");
          }
          let source;
          try {
            // A devcrew/* branch is one of DevCrew's pull requests, read from DevCrew's own copy (2026-11-28).
            source = await projectSource(projectsIn(deps.db), { project: body.project, branch: body.branch, ticket: body.ticket }, (root, branch) =>
              fetchPrBranch(root, branch, deps.prBranches),
            );
          } catch (error) {
            refusal(error);
          }
          const run = await runDeps(stored);
          try {
            const started = await startProjectLesson(run, { id, learner, level: level as Level, source: source! });
            stored.record = started.record;
            lessons.set(id, stored);
            await keep(stored);
            started.done.catch(whenFailed(stored));
          } catch (error) {
            refusal(error);
          }
          return view(stored);
        }

        if (typeof bugId !== "string" || !(await practiceBugs()).some((b) => b.id === bugId)) throw new LearnError(400, "Pick one of the practice lessons.");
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
      whose: "theirs",
      run: async (match, _request, _url, who) => view(await lesson(match[1]!, who)),
    },
    {
      // The learner's answers and the approval. The lesson's state decides what is allowed: a refusal is a 409.
      method: "POST",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/(guess|exercise|understand|approve)$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const stored = await lesson(match[1]!, who);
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
      // The learner pressed OK on the plan, with one answer per open question: only now does the crew start.
      method: "POST",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/plan-ok$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const stored = await lesson(match[1]!, who);
        const body = await deps.readJson(request);
        const answers = body.answers ?? [];
        if (!Array.isArray(answers) || !answers.every((a) => typeof a === "string")) throw new LearnError(400, "Send the plan's answers as a list of texts.");
        try {
          const { done } = await okThePlan(await runDeps(stored), stored.record, answers as string[]);
          done.catch(whenFailed(stored));
        } catch (error) {
          refusal(error);
        }
        return view(stored);
      },
    },
    {
      // The learner wants to change the task: back to draft with the task kept, or a new plan from a new task.
      method: "POST",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/change-task$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const stored = await lesson(match[1]!, who);
        const body = await deps.readJson(request);
        if (body.ticket !== undefined && typeof body.ticket !== "string") throw new LearnError(400, "Send the new task as text.");
        try {
          const { done } = await changeTheTask(await runDeps(stored), stored.record, body.ticket as string | undefined);
          done.catch(whenFailed(stored));
        } catch (error) {
          refusal(error);
        }
        return view(stored);
      },
    },
    {
      // A finished lesson on the learner's own project goes to the Implement page as a proposal (asked for by
      // Abdulrahman, 2026-11-28). This writes only a new folder under DevCrew's proposals/: the project is not touched
      // and nothing is pushed. A draft pull request comes only from that proposal's page, after a typed yes (open-pr).
      method: "POST",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/send$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const stored = await lesson(match[1]!, who);
        if (sending.has(stored.id)) throw new LearnError(409, "This lesson is being sent to the Implement page already.");
        sending.add(stored.id);
        try {
          let files: Record<string, string> = {};
          try {
            files = lessonProposalFiles(stored.record);
          } catch (error) {
            refusal(error);
          }
          const source = stored.record.project!.source;
          const { id } = await saveProposal(proposalsDir, source.project, source.baseCommit, files);
          stored.record.sentAs = id;
          await keep(stored);
        } finally {
          sending.delete(stored.id);
        }
        return view(stored);
      },
    },
    {
      // The code panel: only what the lesson may show now. Before the guess, the file list at the base and the files
      // the plan allows; after it, the change by file, and (with ?file=) one changed file before and after.
      method: "GET",
      pattern: /^\/api\/learn\/lessons\/([0-9a-f]{12})\/code$/,
      whose: "theirs",
      run: async (match, _request, url, who) => {
        const stored = await lesson(match[1]!, who);
        const { record } = stored;
        const guessed = record.lesson.guessAnswer !== undefined;
        const root = record.root ?? record.project?.source.root;
        const baseCommit = record.baseCommit ?? record.project?.source.baseCommit;
        const file = url.searchParams.get("file");
        if (file !== null) {
          if (!SAFE_PATH.test(file)) throw new LearnError(400, "That is not a file of the project.");
          if (!guessed) throw new LearnError(409, "Guess first: the crew's work is shown after your guess.");
          if (!record.change || !Object.hasOwn(record.change.files, file)) throw new LearnError(403, "The code panel only shows the files the crew changed.");
          const before = root && baseCommit ? await baseFileReader(root, baseCommit)(file) : { missing: true as const };
          return { file, before: "text" in before ? before.text : null, after: hideAnswer(record.lesson, record.change.files[file]!) };
        }
        const bug = (await practiceBugs()).find((b) => b.id === record.lesson.bugId);
        const files = root && baseCommit ? await filesAt(root, baseCommit) : [];
        const allowed = record.lesson.projectPlan?.files ?? bug?.spec.files ?? [];
        return {
          files,
          allowed,
          // The files the plan lets the crew change, matched as `implement` matches them (paths, folders and globs).
          inPlan: files.filter((f) => allowsFile(allowed, f)),
          ...(guessed && record.change
            ? { changed: patchByFile(record.change.patch).map((c) => ({ ...c, diff: hideAnswer(record.lesson, c.diff, true) })) }
            : {}),
        };
      },
    },
    {
      // A learner's level and kept skills, each with the lesson that proved it.
      method: "GET",
      pattern: /^\/api\/learn\/progress$/,
      whose: "theirs",
      run: async (_match, _request, url, who) => {
        await ready;
        const learner = who.kind === "person" ? ownerKey(who) : (url.searchParams.get("learner") ?? "").replace(/\s+/g, " ").trim();
        if (learner === "") throw new LearnError(400, "Say whose progress: ?learner=<name>.");
        if (who.kind === "owner" && /^github:/i.test(learner)) throw new LearnError(404, "There is no such learner.");
        return { learner, ...levelFrom(lessonsOf(learner)), skills: await learnerSkills(deps.db, learner) };
      },
    },
  ];
  return { routes, ready };
}
