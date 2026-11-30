// The practice project for the learning section (Mentor v1, item M2): a small restaurant site with three bugs of
// rising difficulty, each with a spec and a known correct fix kept outside the project.
//
// Each lesson gets its own fresh git copy of the project under DevCrew's git-ignored .cache/practice/, so a lesson
// never touches the original in practice/restaurant/, and two lessons never share a copy.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseSpec, type Spec } from "./spec.ts";

const run = promisify(execFile);

/** DevCrew's practice folder: the project, the specs, the fixes and the list of bugs. */
export const PRACTICE_DIR = fileURLToPath(new URL("../practice/", import.meta.url));

/** Where the lessons' copies are made, in DevCrew's own git-ignored folder. */
export const PRACTICE_COPIES = path.join(".cache", "practice");

/** Copies older than this are removed: a lesson's result is kept in its job, not in its copy. */
export const COPY_DAYS = 30;

/** A lesson id as the screen makes job ids: twelve hex characters. Nothing else becomes a folder name. */
const LESSON_ID = /^[0-9a-f]{12}$/;

/** A practice bug's id: lower-case words joined by dashes. */
const BUG_ID = /^[a-z]+(?:-[a-z]+)*$/;

export interface PracticeBug {
  id: string;
  /** 1 (first lesson) to 3. */
  difficulty: number;
  /** What the learner sees, in Arabic. */
  title: string;
  spec: Spec;
  /** The folder holding the known fix: whole files, at their paths in the project. */
  fixDir: string;
}

/** The practice bugs, easiest first, each spec checked as `implement` checks one. Throws on anything malformed. */
export async function loadPracticeBugs(dir: string = PRACTICE_DIR): Promise<PracticeBug[]> {
  const list: unknown = JSON.parse(await readFile(path.join(dir, "lessons.json"), "utf8"));
  if (!Array.isArray(list)) throw new Error("practice/lessons.json must be a list");
  const bugs: PracticeBug[] = [];
  for (const entry of list as Record<string, unknown>[]) {
    const { id, difficulty, title, spec, fix } = entry;
    if (typeof id !== "string" || !BUG_ID.test(id)) throw new Error(`practice/lessons.json: "${String(id)}" is not a bug id`);
    if (typeof difficulty !== "number" || ![1, 2, 3].includes(difficulty)) throw new Error(`practice bug ${id}: difficulty must be 1, 2 or 3`);
    if (typeof title !== "string" || title.trim() === "") throw new Error(`practice bug ${id}: it needs a title`);
    if (typeof spec !== "string" || typeof fix !== "string") throw new Error(`practice bug ${id}: it needs a spec file and a fix folder`);
    const specFile = path.join(dir, spec);
    bugs.push({
      id,
      difficulty,
      title,
      spec: parseSpec(JSON.parse(await readFile(specFile, "utf8")), specFile),
      fixDir: path.join(dir, fix),
    });
  }
  if (new Set(bugs.map((b) => b.id)).size !== bugs.length) throw new Error("practice/lessons.json lists a bug twice");
  return bugs.sort((a, b) => a.difficulty - b.difficulty);
}

/** The known fix of a bug: each file's path in the project, with forward slashes, and its whole text. */
export async function readFix(bug: Pick<PracticeBug, "fixDir">): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const names = await readdir(bug.fixDir, { recursive: true });
  for (const name of names.sort()) {
    const full = path.join(bug.fixDir, name);
    if ((await stat(full)).isFile()) files.set(name.replaceAll("\\", "/"), await readFile(full, "utf8"));
  }
  return files;
}

/** git, with nothing from the person's own configuration changing what is built, and a fixed author. */
const GIT = [
  "-c", "core.autocrlf=false",
  "-c", "gc.auto=0",
  "-c", "commit.gpgSign=false",
  "-c", "init.defaultBranch=main",
  "-c", "user.name=Your Agentors",
  "-c", "user.email=practice@youragentors.com",
];

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", [...GIT, "-C", root, ...args]);
  return stdout.trim();
}

/**
 * Makes a lesson's own copy of the practice project, as a git repository with one commit, and returns where it is
 * and that commit. Never overwrites: a copy that already exists is refused.
 */
export async function copyPractice(
  lessonId: string,
  into: string = PRACTICE_COPIES,
  project: string = path.join(PRACTICE_DIR, "restaurant"),
): Promise<{ root: string; baseCommit: string }> {
  if (!LESSON_ID.test(lessonId)) throw new Error(`"${lessonId}" is not a lesson id`);
  const root = path.resolve(into, lessonId);
  await mkdir(path.dirname(root), { recursive: true });
  try {
    await stat(root);
    throw new Error(`The practice copy ${root} already exists`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await cp(project, root, { recursive: true, errorOnExist: true, force: false });
  await git(root, ["init", "-q"]);
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", "The practice project, as each lesson starts"]);
  return { root, baseCommit: await git(root, ["rev-parse", "HEAD"]) };
}

/** Removes the lessons' copies older than `days`. Only folders named as lesson ids, inside `into`, are touched. */
export async function removeOldCopies(into: string = PRACTICE_COPIES, now: Date = new Date(), days = COPY_DAYS): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(into);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!LESSON_ID.test(name)) continue;
    const folder = path.join(into, name);
    const info = await stat(folder);
    if (info.isDirectory() && now.getTime() - info.mtimeMs > days * 86_400_000) {
      await rm(folder, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}

/**
 * The known fix of a bug as a git diff against the practice project, for the teacher's golden set: made in a
 * throwaway copy under the system temp folder, which is removed afterwards.
 */
export async function fixDiff(bug: Pick<PracticeBug, "fixDir">, project: string = path.join(PRACTICE_DIR, "restaurant")): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), "devcrew-practice-diff-"));
  try {
    const { root } = await copyPractice(randomBytes(6).toString("hex"), scratch, project);
    for (const [file, text] of await readFix(bug)) await writeFile(path.join(root, file), text);
    return await git(root, ["diff", "--no-color"]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
