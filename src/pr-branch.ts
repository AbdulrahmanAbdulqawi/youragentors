// A DevCrew pull request's branch, fetched into DevCrew's own folder (v3,
// item 4.3, decision D9 option (a)).
//
// A fix for a devcrew/* pull request is built on that branch's commits, which
// usually exist only on GitHub: open-pr built them in a scratch repository and
// pushed them. Fetching them into the target repository would write to it,
// which DevCrew never does. So each target gets its own bare repository under
// DevCrew's git-ignored .cache/pr-branches/. It borrows the target's objects
// through git's alternates file (as src/proposal.ts does), fetches only the
// devcrew/* branch asked for from the target's GitHub origin, and keeps it as
// a local branch of the same name. When a base is a devcrew/* branch, the spec
// writer, the implementer, the sandbox, the reviewers and open-pr read this
// copy instead of the target. The target is only read.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { BRANCH_PREFIX, parseGitHubRemote } from "./open-pr.ts";
import { gitRead } from "./repo.ts";
import { gitTokenOptions, hideToken } from "./github.ts";

const run = promisify(execFile);

/** DevCrew's own folder for these copies, under its git-ignored .cache/. */
export const PR_BRANCHES_DIR = path.join(".cache", "pr-branches");

/**
 * Settings for every git command on the copy, so that nothing in the person's
 * own git configuration changes what is fetched or kept.
 */
const COPY_GIT = ["-c", "core.autocrlf=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "fetch.recurseSubmodules=false"];

export class PrBranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrBranchError";
  }
}

export interface PrBranchOptions {
  /** Where the copies live; PR_BRANCHES_DIR (in DevCrew's working folder) unless a test gives its own. */
  dir?: string;
  /** Where to fetch from instead of the origin's URL. Tests give a local bare repository; nothing else sets it. */
  fetchUrl?: (originUrl: string) => string;
  /** DEVCREW_GITHUB_TOKEN, sent to github.com when fetching, as decision D18 says; unset, the person's own git sign-in. */
  token?: string;
}

/**
 * A devcrew/* branch name DevCrew will fetch: letters, digits, . _ - and /, each part starting with a letter, digit
 * or _, never "..", a ".lock" part or a part ending in ".".
 */
export function isPrBranch(ref: string): boolean {
  if (!ref.startsWith(BRANCH_PREFIX) || ref.length > 200) return false;
  const parts = ref.slice(BRANCH_PREFIX.length).split("/");
  return parts.every((p) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p) && !p.includes("..") && !p.endsWith(".lock") && !p.endsWith("."));
}

async function copyGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", [...COPY_GIT, "-C", dir, ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

const stderrOf = (error: unknown): string => String((error as { stderr?: unknown }).stderr ?? (error as Error).message).trim();

/** The target's origin URL and the folder of its copy: one per target folder, named after its GitHub repository. */
async function copyOf(targetRoot: string, options: PrBranchOptions): Promise<{ target: string; originUrl: string; copy: string }> {
  const target = path.resolve(targetRoot);
  let originUrl: string;
  try {
    originUrl = (await gitRead(target, ["remote", "get-url", "origin"])).trim();
  } catch {
    throw new PrBranchError(`${target} has no "origin" remote, so DevCrew does not know where its pull requests' branches are.`);
  }
  const { owner, repo } = parseGitHubRemote(originUrl);
  // Two folders can hold clones of the same repository; each gets its own copy, since each lends its own objects.
  const key = createHash("sha256").update(target.toLowerCase()).digest("hex").slice(0, 10);
  return { target, originUrl, copy: path.resolve(options.dir ?? PR_BRANCHES_DIR, `${owner}__${repo}-${key}.git`) };
}

/**
 * Fetches a devcrew/* branch from the target's GitHub origin into DevCrew's
 * own copy and returns the copy's folder and the commit the branch is at. The
 * GitHub token is sent when one is set (decision D18), else the person's own git sign-in. The target is only read.
 */
export async function fetchPrBranch(targetRoot: string, branch: string, options: PrBranchOptions = {}): Promise<{ repoRoot: string; commit: string }> {
  if (!isPrBranch(branch)) {
    throw new PrBranchError(`"${branch}" is not a DevCrew pull request branch (devcrew/…); DevCrew only fetches its own branches.`);
  }
  const { target, originUrl, copy } = await copyOf(targetRoot, options);
  let objects: string;
  let shallow: string;
  try {
    objects = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trim();
    shallow = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"])).trim();
  } catch {
    throw new PrBranchError(`${target} is not a git repository.`);
  }
  if (!(await stat(copy).then((s) => s.isDirectory(), () => false))) {
    await mkdir(path.dirname(copy), { recursive: true });
    await run("git", [...COPY_GIT, "init", "-q", "--bare", copy]);
  }
  // Borrow the target's objects, written each time in case the target folder moved.
  await writeFile(path.join(copy, "objects", "info", "alternates"), `${objects}\n`);
  // A shallow target lacks the parents of its oldest commits; its shallow file says where history stops.
  try {
    await copyFile(shallow, path.join(copy, "shallow"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await rm(path.join(copy, "shallow"), { force: true });
  }
  // open-pr reads origin from the proposal's repository: here, the copy.
  await copyGit(copy, ["config", "remote.origin.url", originUrl]);
  const from = options.fetchUrl ? options.fetchUrl(originUrl) : originUrl;
  try {
    await copyGit(copy, [...(options.token ? gitTokenOptions(options.token) : []), "fetch", "-q", "--no-tags", "--end-of-options", from, `refs/heads/${branch}`]);
  } catch (error) {
    throw new PrBranchError(`Fetching ${branch} from ${originUrl} failed: ${hideToken(stderrOf(error), options.token)}`);
  }
  const commit = (await copyGit(copy, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
  // DevCrew's own ref in its own copy; nothing is pushed.
  await copyGit(copy, ["update-ref", `refs/heads/${branch}`, commit]);
  return { repoRoot: copy, commit };
}

/**
 * The repository to read for `base`: the target itself, or, when `base` is a
 * devcrew/* branch, DevCrew's copy holding it. Throws when that branch has not
 * been fetched yet. Reads only.
 */
export async function repoForBase(targetRoot: string, base: string, options: PrBranchOptions = {}): Promise<string> {
  if (!base.startsWith(BRANCH_PREFIX)) return path.resolve(targetRoot);
  if (!isPrBranch(base)) throw new PrBranchError(`"${base}" is not a DevCrew pull request branch DevCrew reads.`);
  const { copy } = await copyOf(targetRoot, options);
  try {
    await gitRead(copy, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${base}^{commit}`]);
  } catch {
    throw new PrBranchError(
      `${base} is the branch of a DevCrew pull request, and DevCrew has not fetched it yet. ` +
        "Read the pull request first: pr-fix on the command line, or on the screen Implement → New change → \"Or fix one of DevCrew's pull requests\".",
    );
  }
  return copy;
}

/** DevCrew's own folder for stacked starting points (decision D11), under its git-ignored .cache/. */
export const STACKS_DIR = path.join(".cache", "stacks");

/** A proposal's change to stack: its name for a person, and the patch it proposed. */
export interface StackedPatch {
  name: string;
  patch: string;
}

/**
 * Where a spec that waits for other specs starts (decision D11, approved 2026-11-22: each spec is its own agent,
 * built on the proposals of the specs it waits for instead of waiting for them to be merged). In DevCrew's own bare
 * copy of the target, which borrows the target's objects, it makes one commit per patch on top of `baseCommit`, in
 * order, and returns the copy and the last commit. Each patch is applied in a throwaway worktree of the copy and
 * removed after. The target repository is only read; nothing is pushed.
 */
export async function stackProposals(
  targetRoot: string,
  baseCommit: string,
  patches: readonly StackedPatch[],
  options: { dir?: string } = {},
): Promise<{ repoRoot: string; commit: string }> {
  if (!/^[0-9a-f]{40}$/.test(baseCommit)) throw new PrBranchError(`"${baseCommit}" is not a full commit id to stack on.`);
  const target = path.resolve(targetRoot);
  let objects: string;
  let shallow: string;
  try {
    objects = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trim();
    shallow = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"])).trim();
  } catch {
    throw new PrBranchError(`${target} is not a git repository.`);
  }
  const key = createHash("sha256").update(target.toLowerCase()).digest("hex").slice(0, 10);
  const copy = path.resolve(options.dir ?? STACKS_DIR, `${path.basename(target).replace(/[^A-Za-z0-9._-]/g, "_")}-${key}.git`);
  // One stacking at a time per copy: two specs of a plan start together, and two "git init" of the same new copy
  // collided (ReelHub's WhatsApp plan, 2026-11-22: spec-2 stopped with "File exists" while spec-3 went on).
  const before = stacking.get(copy) ?? Promise.resolve();
  const mine = before.then(() => stackInto(copy, objects, shallow, baseCommit, patches));
  const settled = mine.catch(() => undefined);
  stacking.set(copy, settled);
  void settled.then(() => {
    if (stacking.get(copy) === settled) stacking.delete(copy);
  });
  return mine;
}

/** The stacking running or waiting for each copy, newest last: the next one starts when it ends. */
const stacking = new Map<string, Promise<unknown>>();

async function stackInto(copy: string, objects: string, shallow: string, baseCommit: string, patches: readonly StackedPatch[]): Promise<{ repoRoot: string; commit: string }> {
  if (!(await stat(copy).then((s) => s.isDirectory(), () => false))) {
    await mkdir(path.dirname(copy), { recursive: true });
    await run("git", [...COPY_GIT, "init", "-q", "--bare", copy]);
  }
  await writeFile(path.join(copy, "objects", "info", "alternates"), `${objects}\n`);
  try {
    await copyFile(shallow, path.join(copy, "shallow"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await rm(path.join(copy, "shallow"), { force: true });
  }
  let commit = baseCommit;
  for (const { name, patch } of patches) {
    if (patch.trim() === "") continue;
    const work = path.join(copy, "stack-work", randomBytes(6).toString("hex"));
    try {
      await copyGit(copy, ["worktree", "add", "-q", "--detach", work, commit]);
      const patchFile = path.join(copy, "stack-work", `${path.basename(work)}.patch`);
      await writeFile(patchFile, patch);
      try {
        await copyGit(work, ["apply", "--index", "--whitespace=nowarn", patchFile]);
      } catch (error) {
        throw new PrBranchError(`${name}'s proposal does not apply on top of the specs before it: ${stderrOf(error).split("\n")[0]}`);
      } finally {
        await rm(patchFile, { force: true });
      }
      await copyGit(work, ["-c", "user.name=DevCrew", "-c", "user.email=devcrew@localhost", "commit", "-q", "--no-verify", "--allow-empty", "-m", `DevCrew: ${name}'s proposal`]);
      commit = (await copyGit(work, ["rev-parse", "HEAD"])).trim();
    } finally {
      await copyGit(copy, ["worktree", "remove", "-f", work]).catch(() => rm(work, { recursive: true, force: true }));
    }
  }
  // Kept by a ref of DevCrew's own, so the copy's commits are not lost before the proposals built on them are read.
  await copyGit(copy, ["update-ref", `refs/devcrew/stacks/${commit}`, commit]);
  return { repoRoot: copy, commit };
}

/**
 * The tree of a commit: one hash for all its files and their contents. Two commits with the same tree hold exactly
 * the same files, wherever they are and whatever their history (2026-11-23: how a rebuilt chain is checked against
 * what a proposal was tested on). Reads only.
 */
export async function treeOf(repoRoot: string, commit: string): Promise<string> {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new PrBranchError(`"${commit}" is not a commit id.`);
  try {
    return (await gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{tree}`])).trim();
  } catch {
    throw new PrBranchError(`The commit ${commit.slice(0, 7)} is not in ${repoRoot}.`);
  }
}

/** Whether two commits of one repository hold exactly the same files. */
export async function sameTree(repoRoot: string, a: string, b: string): Promise<boolean> {
  return (await treeOf(repoRoot, a)) === (await treeOf(repoRoot, b));
}
