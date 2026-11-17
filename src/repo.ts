// Reads a local git repository. Read-only: lists and reads tracked files,
// never writes. File names and contents are untrusted data.

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Files larger than this are skipped (generated or vendored, usually). */
const MAX_FILE_BYTES = 300_000;

const SKIPPED_EXTENSIONS = new Set([
  // images, fonts, media, archives, binaries
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".avif", ".bmp", ".svg",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".mp3", ".mp4", ".mov", ".webm", ".wav", ".pdf",
  ".zip", ".gz", ".tar", ".7z", ".jar", ".exe", ".dll", ".so", ".wasm",
  // generated
  ".lock", ".map", ".min.js", ".min.css",
]);
const SKIPPED_NAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);

/**
 * Machine-written source that only repeats what hand-written files say. In one
 * .NET repository, Entity Framework's *.Designer.cs snapshots were 43% of all
 * chunks and crowded real code out of the search results.
 */
const GENERATED = /(\.designer\.cs|modelsnapshot\.cs|\.g\.cs|\.g\.dart|\.freezed\.dart|\.generated\.[a-z]+)$/;

async function git(root: string, args: string[]): Promise<string> {
  // safe.directory: inside the container the repo is a read-only mount owned
  // by another user, which git refuses to read by default. No shell is used,
  // so file names cannot inject commands.
  const { stdout } = await run("git", ["-c", "safe.directory=*", "-C", root, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

export interface RepoInfo {
  readonly root: string;
  /** HEAD commit, or undefined for a repository with no commits. */
  readonly commit: string | undefined;
  /** Tracked files, as forward-slash paths relative to the root. */
  readonly files: string[];
}

export async function readRepo(root: string): Promise<RepoInfo> {
  const absolute = path.resolve(root);
  let files: string[];
  try {
    files = (await git(absolute, ["ls-files", "-z"])).split("\0").filter(Boolean);
  } catch (error) {
    throw new Error(`${absolute} is not a readable git repository: ${(error as Error).message}`);
  }
  const commit = await git(absolute, ["rev-parse", "HEAD"]).then(
    (out) => out.trim(),
    () => undefined,
  );
  return { root: absolute, commit, files };
}

export type SkipReason = "extension" | "generated" | "too large" | "binary" | "unreadable";

/**
 * Why a path is left out by its name alone, without reading it: a binary or
 * lock-file extension, or generated source. The indexer and the diff reader
 * both use this, so a review never covers a file the index would not hold.
 */
export function skippedByName(file: string): "extension" | "generated" | undefined {
  const lower = file.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  if (SKIPPED_NAMES.has(name) || [...SKIPPED_EXTENSIONS].some((ext) => lower.endsWith(ext))) {
    return "extension";
  }
  return GENERATED.test(lower) ? "generated" : undefined;
}

/** Run a read-only git command in a repository. No shell is involved. */
export const gitRead = git;

/** The file's text, or the reason it is not indexed. */
export async function readTextFile(
  root: string,
  file: string,
): Promise<{ text: string } | { skipped: SkipReason }> {
  const byName = skippedByName(file);
  if (byName) return { skipped: byName };
  const full = path.join(root, file);
  try {
    if ((await stat(full)).size > MAX_FILE_BYTES) return { skipped: "too large" };
    const bytes = await readFile(full);
    if (bytes.subarray(0, 8000).includes(0)) return { skipped: "binary" };
    return { text: bytes.toString("utf8") };
  } catch {
    // Tracked but deleted in the working tree, a broken symlink, and so on.
    return { skipped: "unreadable" };
  }
}
