// Builds the implementer's proposed change as a git commit, without touching
// the target repository.
//
// A scratch repository in the system's temporary folder borrows the target's
// objects through git's `alternates` file, so it can read every commit of the
// target without copying or changing it. The new file contents become a
// commit on top of the base there; readChange reads it back as `review`
// reads any change, and `git diff` writes the patch. The target is only ever
// read (rev-parse), and the scratch repository is removed when the caller is
// done with it, whether or not that succeeded.

import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type Change, readChange, resolveCommit } from "./diff.ts";
import { gitRead } from "./repo.ts";

const run = promisify(execFile);

/** Every scratch repository is a folder with this prefix under the system's temporary folder. */
export const SCRATCH_PREFIX = "devcrew-proposal-";

/**
 * Settings for every git command in the scratch repository, so that nothing
 * in the user's own git configuration changes what is built: no line-ending
 * conversion (a CRLF file stays byte for byte), no background gc, no commit
 * signing, a fixed author, and paths taken literally rather than as patterns.
 */
const SCRATCH_GIT = [
  "--literal-pathspecs",
  "-c", "core.autocrlf=false",
  "-c", "core.safecrlf=false",
  "-c", "gc.auto=0",
  "-c", "commit.gpgSign=false",
  "-c", "user.name=DevCrew",
  "-c", "user.email=devcrew@localhost",
  "-c", "core.quotePath=false",
];

export class ProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalError";
  }
}

/** Runs git in the scratch repository, optionally feeding it text on standard input. No shell is used. */
async function scratchGit(dir: string, args: string[], input?: string): Promise<string> {
  const pending = run("git", [...SCRATCH_GIT, "-C", dir, ...args], { maxBuffer: 64 * 1024 * 1024 });
  if (input !== undefined) {
    // A git that fails before reading its input closes the pipe (EPIPE). Its
    // exit status rejects `pending` with the real reason, so that is what counts.
    pending.child.stdin?.on("error", () => {});
    pending.child.stdin?.end(input);
  }
  const { stdout } = await pending;
  return stdout;
}

const stderrOf = (error: unknown): string =>
  String((error as { stderr?: unknown }).stderr ?? (error as Error).message).trim();

export interface Proposal {
  /**
   * The change from the base to the proposal, as `review` reads a change. Its
   * repoRoot is the scratch repository, which exists only while the callback
   * given to withProposal runs.
   */
  change: Change;
  /** The change as a patch that applies to the target with `git apply`. */
  patch: string;
  /** The proposal's commit in the scratch repository. */
  commit: string;
}

/**
 * Makes a scratch repository that reads the target's objects (and its shallow
 * file, when the target is a shallow clone) and has the base in its index.
 * The caller removes `dir`.
 */
async function makeScratch(targetRoot: string, base: string, scratchRoot: string): Promise<{ dir: string; baseCommit: string }> {
  const target = path.resolve(targetRoot);
  let objects: string;
  try {
    objects = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trim();
  } catch {
    throw new ProposalError(`${target} is not a git repository.`);
  }
  const baseCommit = await resolveCommit(target, base);
  const dir = await mkdtemp(path.join(scratchRoot, SCRATCH_PREFIX));
  try {
    await scratchGit(dir, ["init", "-q"]);
    // Read the target's objects from where they are; new objects go to the scratch repository.
    await writeFile(path.join(dir, ".git", "objects", "info", "alternates"), `${objects}\n`);
    // A shallow clone lacks the parents of its oldest commits. Its `shallow` file says
    // where history stops; without a copy, git in the scratch repository looks for those
    // parents and fails (merge-base finds "no common ancestor").
    const shallow = (await gitRead(target, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"])).trim();
    try {
      await copyFile(shallow, path.join(dir, ".git", "shallow"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await scratchGit(dir, ["read-tree", baseCommit]);
    return { dir, baseCommit };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Builds the proposal from the new contents of each file it touches (the
 * accepted edits, from checkEdits), hands it to `use`, and removes the
 * scratch repository afterwards. A file keeps the mode it has at the base;
 * a new file is a plain file (100644). The scratch repository is made in
 * `scratchRoot`, the system temp folder unless a test gives its own.
 */
export async function withProposal<T>(
  targetRoot: string,
  base: string,
  files: ReadonlyMap<string, string>,
  use: (proposal: Proposal) => Promise<T>,
  scratchRoot: string = tmpdir(),
): Promise<T> {
  if (files.size === 0) throw new ProposalError("No edit was accepted, so there is no change to build.");
  const { dir, baseCommit } = await makeScratch(targetRoot, base, scratchRoot);
  try {
    for (const [file, text] of files) {
      const blob = (await scratchGit(dir, ["hash-object", "-w", "--no-filters", "--stdin"], text)).trim();
      // "<mode> <sha> <stage>\t<path>" for a file already at the base.
      const entry = (await scratchGit(dir, ["ls-files", "--stage", "--", file]))
        .split("\n")
        .find((line) => line.endsWith(`\t${file}`));
      const mode = entry?.split(" ")[0] ?? "100644";
      try {
        await scratchGit(dir, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${file}`]);
      } catch (error) {
        throw new ProposalError(`The change cannot be built: git refused ${file} (${stderrOf(error)}).`);
      }
    }

    let commit: string;
    try {
      const tree = (await scratchGit(dir, ["write-tree"])).trim();
      commit = (await scratchGit(dir, ["commit-tree", tree, "-p", baseCommit, "-m", "DevCrew proposal (not applied)"])).trim();
    } catch (error) {
      throw new ProposalError(`The change cannot be built: ${stderrOf(error)}`);
    }
    const change = await readChange(dir, baseCommit, commit);
    const patch = await scratchGit(dir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", baseCommit, commit, "--"]);
    return await use({ change, patch, commit });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface PatchCommit {
  /** The commit: the base plus the patch, with `message`. */
  commit: string;
  /** The files the patch touches. */
  files: string[];
  /** The scratch repository that holds the commit; removed when `use` returns. */
  dir: string;
}

/**
 * Rebuilds a saved proposal (its change.patch) on the base as a commit with
 * `message`, hands it to `use`, and removes the scratch repository afterwards.
 * Used by open-pr to push exactly the patch a person read. The target is only read.
 */
export async function withPatchCommit<T>(
  targetRoot: string,
  base: string,
  patch: string,
  message: string,
  use: (built: PatchCommit) => Promise<T>,
  scratchRoot: string = tmpdir(),
): Promise<T> {
  const { dir, baseCommit } = await makeScratch(targetRoot, base, scratchRoot);
  try {
    try {
      await scratchGit(dir, ["apply", "--cached", "--whitespace=nowarn", "-"], patch);
    } catch (error) {
      throw new ProposalError(`The patch does not apply to ${base}: ${stderrOf(error)}`);
    }
    const tree = (await scratchGit(dir, ["write-tree"])).trim();
    const commit = (await scratchGit(dir, ["commit-tree", tree, "-p", baseCommit, "-F", "-"], message)).trim();
    const files = (await scratchGit(dir, ["diff", "--name-only", baseCommit, commit, "--"])).split("\n").filter(Boolean);
    if (files.length === 0) throw new ProposalError("The patch changes nothing.");
    return await use({ commit, files, dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
