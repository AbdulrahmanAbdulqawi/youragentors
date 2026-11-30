// Where a lesson's code comes from (Mentor v2, item N2).
//
// A practice lesson gets its own fresh copy of the restaurant (src/practice.ts). A lesson on the learner's own project
// reads that project in place (decision N-D4): a project on the Projects page, at the commit its branch points to when
// the lesson starts. Nothing is copied and nothing in the project's folder is written: git's objects are read
// (src/diff.ts, src/edits.ts), and the implement run builds its change in a scratch repository of its own, as
// `implement` always does. The working tree, uncommitted edits and untracked files such as .env are never read.

import type { Db } from "./db.ts";
import { DiffError, resolveCommit, resolveRepo } from "./diff.ts";
import { BRANCH_PREFIX } from "./open-pr.ts";
import { PrBranchError } from "./pr-branch.ts";
import { gitRead } from "./repo.ts";

/**
 * Reads one of DevCrew's pull request branches (devcrew/…) into DevCrew's own copy and says where and at which commit
 * (src/pr-branch.ts fetchPrBranch). The project's folder is only read; tests give their own.
 */
export type FetchPrBranch = (projectRoot: string, branch: string) => Promise<{ repoRoot: string; commit: string }>;

/** The most branches and files a lesson lists: enough for a big project, never a flood. */
export const MAX_BRANCHES = 200;
export const MAX_FILES = 5000;

/** The projects on the Projects page, by name: what a lesson may start from. */
export async function listProjects(db: Db): Promise<{ name: string; root: string }[]> {
  return (await db.query("SELECT name, root FROM repos ORDER BY name")).rows as { name: string; root: string }[];
}

/** A project's branches, most recently changed first; none when its folder cannot be read on this computer. Read-only. */
export async function branchesOf(root: string): Promise<string[]> {
  try {
    const list = await gitRead(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]);
    return list.split("\n").map((b) => b.trim()).filter(Boolean).slice(0, MAX_BRANCHES);
  } catch {
    return [];
  }
}

/** The paths of a repository's files at a commit, for the code panel; none when it cannot be read. Read-only. */
export async function filesAt(root: string, commit: string): Promise<string[]> {
  try {
    const list = await gitRead(root, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "-z", commit]);
    return list.split("\0").filter(Boolean).slice(0, MAX_FILES);
  } catch {
    return [];
  }
}

/** The longest task a learner may type: a ticket, not a document. */
export const TICKET_MAX_CHARS = 4000;

/** A branch a learner may pick: git's usual characters, never an option ("-x") and never a way out ("..). */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/** A lesson's project: which one, which branch and commit, and the task the learner typed. */
export interface ProjectSource {
  /** The project's name on the Projects page. */
  project: string;
  branch: string;
  /** The task as the learner typed it. Untrusted: it only ever goes to a model fenced, as data. */
  ticket: string;
  /** The project's folder, or DevCrew's own copy holding a devcrew/* pull request branch (src/pr-branch.ts). Only read. */
  root: string;
  /** The branch's commit when the lesson started: the lesson's base, fixed for the whole lesson. */
  baseCommit: string;
}

/** A project, branch or task a lesson cannot start from, said in plain words. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceError";
  }
}

/** The folder of a project on the Projects page, or undefined when there is no such project. */
export type FindProject = (name: string) => Promise<string | undefined>;

/** Projects as the Projects page keeps them: the `repos` table. */
export const projectsIn =
  (db: Db): FindProject =>
  async (name) => {
    const found = await db.query("SELECT root FROM repos WHERE name = $1", [name]);
    return found.rows[0]?.root;
  };

/** The task as the learner typed it, trimmed; a SourceError when it is empty or too long. */
export function checkTicket(ticket: unknown): string {
  const text = typeof ticket === "string" ? ticket.trim() : "";
  if (text === "") throw new SourceError("Write the task first: what happens, to whom, and when.");
  if (text.length > TICKET_MAX_CHARS) throw new SourceError(`The task is too long (${TICKET_MAX_CHARS} characters at most).`);
  return text;
}

/**
 * Checks what the learner picked and typed, and fixes the lesson's base: the commit the branch points to now. Throws a
 * SourceError for an unknown project, a branch that is not there, or an empty or overlong task. Read-only.
 */
export async function projectSource(
  findProject: FindProject,
  input: { project: unknown; branch: unknown; ticket: unknown },
  fetchPrBranch?: FetchPrBranch,
): Promise<ProjectSource> {
  const project = typeof input.project === "string" ? input.project.trim() : "";
  if (project === "") throw new SourceError("Pick one of your projects.");
  const branch = typeof input.branch === "string" ? input.branch.trim() : "";
  if (!BRANCH.test(branch)) throw new SourceError(`"${branch}" is not a branch name.`);
  const ticket = checkTicket(input.ticket);

  const folder = await findProject(project);
  if (folder === undefined) throw new SourceError(`There is no project called "${project}" on the Projects page.`);
  let root: string;
  try {
    root = await resolveRepo(folder);
  } catch (error) {
    if (error instanceof DiffError) throw new SourceError(`The project "${project}" is no longer a git repository (${folder}).`);
    throw error;
  }
  // One of DevCrew's own pull requests (2026-11-28, a lesson from a point of its review): its branch is on GitHub, not
  // in the project's folder. It is read from DevCrew's own copy, fetched now, so the lesson starts from the pull
  // request as it is and the project's folder is still only read.
  if (branch.startsWith(BRANCH_PREFIX)) {
    if (!fetchPrBranch) throw new SourceError(`"${branch}" is the branch of a pull request, and this lesson cannot read one.`);
    try {
      const fetched = await fetchPrBranch(root, branch);
      return { project, branch, ticket, root: fetched.repoRoot, baseCommit: fetched.commit };
    } catch (error) {
      if (error instanceof PrBranchError) throw new SourceError(error.message);
      throw error;
    }
  }
  let baseCommit: string;
  try {
    // Only a branch of the project itself: refs/heads/, never a tag, a remote or a commit someone typed.
    baseCommit = await resolveCommit(root, `refs/heads/${branch}`);
  } catch (error) {
    if (error instanceof DiffError) throw new SourceError(`The project "${project}" has no branch called "${branch}".`);
    throw error;
  }
  return { project, branch, ticket, root, baseCommit };
}
