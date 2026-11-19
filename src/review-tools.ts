// The reviewers' read-only tools. A reviewer can look at more of the
// repository than the diff shows, and nothing else: it cannot write, run
// anything, or read outside the repository.

import { z } from "zod";
import type { ModelTool } from "./agent.ts";
import { utf8Bytes } from "./pricing.ts";
import { gitRead, skippedByName } from "./repo.ts";

/**
 * A repository path as the model wrote it, checked and normalised. Returns
 * the reason when it is refused.
 *
 * The file is then read from git's object store at the head commit, not from
 * disk. A path can therefore only ever name something inside that commit's
 * tree: there is no file system to climb out of. The checks here turn the
 * obvious attempts into clear messages instead of git errors.
 */
export function checkRepoPath(input: string): { path: string } | { refused: string } {
  const path = input.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (path === "" || /[\0\n\r]/.test(path)) return { refused: "the path is empty or malformed" };
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.startsWith("~")) {
    return { refused: "the path must be relative to the repository root" };
  }
  if (path.split("/").some((part) => part === ".." || part === ".git")) {
    return { refused: "the path may not leave the repository or enter .git" };
  }
  return { path };
}

export interface FileRead {
  /** The text handed to the model: the fenced, numbered lines, or a refusal. */
  text: string;
  ok: boolean;
}

/** What a checked path is at a commit: a regular file's blob, nothing, or something that cannot be read. */
export type FileLookup = { sha: string } | { missing: true } | { refused: string };

/** Looks a path (already checked with checkRepoPath) up at `commit`, without reading it. Read-only. */
export async function lookUpFile(repoRoot: string, commit: string, path: string): Promise<FileLookup> {
  // What the path is at that commit: "<mode> <type> <sha>\t<path>", or nothing.
  let entry: string;
  try {
    entry = (await gitRead(repoRoot, ["ls-tree", commit, "--", path])).trim();
  } catch {
    return { refused: "it could not be looked up" };
  }
  const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t/.exec(entry);
  if (!match || entry.includes("\n")) return { missing: true };
  const [, mode, type, sha] = match;
  if (mode === "120000") return { refused: "it is a symbolic link, and links are not followed" };
  if (type !== "blob") return { refused: "it is not a file" };
  return { sha: sha! };
}

/** A blob's text exactly as stored, or why it is not text. Read-only. */
export async function readBlobText(repoRoot: string, sha: string): Promise<{ text: string } | { refused: string }> {
  const content = await gitRead(repoRoot, ["cat-file", "blob", sha]);
  if (content.slice(0, 8000).includes("\0")) return { refused: "it is a binary file" };
  return { text: content };
}

/**
 * Reads lines of one file as it is at `commit`. Never throws for a bad
 * request: the model gets a sentence it can act on.
 */
export async function readFileAtCommit(
  repoRoot: string,
  commit: string,
  requested: string,
  options: { startLine?: number; endLine?: number; maxBytes: number; boundary: string },
): Promise<FileRead> {
  const refuse = (why: string): FileRead => ({ text: `Cannot read "${requested}": ${why}.`, ok: false });

  const checked = checkRepoPath(requested);
  if ("refused" in checked) return refuse(checked.refused);
  const { path } = checked;

  const found = await lookUpFile(repoRoot, commit, path);
  if ("missing" in found) return refuse("there is no such file in the reviewed version (directories cannot be read)");
  if ("refused" in found) return refuse(found.refused);
  if (skippedByName(path)) return refuse("binary, lock and generated files are not read");

  const blob = await readBlobText(repoRoot, found.sha);
  if ("refused" in blob) return refuse(blob.refused);
  return numberedLines(path, blob.text, options, requested);
}

/**
 * Lines of a file's text, each with its number in front, fenced as data and
 * cut to `maxBytes`. `requested` is the path as the model wrote it, for a
 * refusal it can act on.
 */
export function numberedLines(
  path: string,
  content: string,
  options: { startLine?: number; endLine?: number; maxBytes: number; boundary: string },
  requested: string = path,
): FileRead {
  const refuse = (why: string): FileRead => ({ text: `Cannot read "${requested}": ${why}.`, ok: false });
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const total = lines.length;
  const start = Math.max(1, Math.floor(options.startLine ?? 1));
  const end = Math.min(total, Math.floor(options.endLine ?? total));
  if (start > total || end < start) {
    return refuse(`it has ${total} lines, so lines ${start}-${options.endLine ?? total} do not exist`);
  }

  const tag = `file-${options.boundary}`;
  const open = (last: number) => `<${tag} path=${JSON.stringify(path)} lines="${start}-${last}" of="${total}">`;
  const close = `</${tag}>`;
  const body: string[] = [];
  let bytes = utf8Bytes(open(end)) + utf8Bytes(close) + 200; // room for the note below
  let last = start - 1;
  for (let n = start; n <= end; n++) {
    const line = `${n}: ${lines[n - 1]}`;
    bytes += utf8Bytes(line) + 1;
    if (bytes > options.maxBytes) break;
    body.push(line);
    last = n;
  }
  if (last < start) return refuse("its first requested line is too long to show");
  const note =
    last < end
      ? `\n(Stopped at line ${last} of ${total}: the result is size-limited. Ask again with start_line=${last + 1} for more.)`
      : "";
  return { text: `${open(last)}\n${body.join("\n")}\n${close}${note}`, ok: true };
}

/** What a reviewer is told read_file does. */
const REVIEW_READ_FILE =
  "Read a file of the repository as it is after the change, with line numbers. Give the path from the repository root, as the diff shows it. Use start_line and end_line to read part of a long file. Read-only.";

/** The read_file tool as the model sees it. */
export const readFileTool = (
  run: (path: string, startLine?: number, endLine?: number) => Promise<string>,
  description: string = REVIEW_READ_FILE,
): ModelTool => ({
  name: "read_file",
  description,
  input: {
    path: z.string().min(1).max(500),
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
  },
  run: (args) =>
    run(
      String(args.path),
      typeof args.start_line === "number" ? args.start_line : undefined,
      typeof args.end_line === "number" ? args.end_line : undefined,
    ),
});
