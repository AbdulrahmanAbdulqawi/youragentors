// Finding tools for the agents that read a target repository (v4 item B3):
// `grep` for exact text or a regular expression, and `list_files` for one
// folder, plus a folder overview for prompts when a repository's file list is
// too long to show whole. All of it runs git read-only over a commit's
// objects; nothing is written. What they return is file content and paths
// from the target, so it is fenced as untrusted data.

import { z } from "zod";
import type { ModelTool } from "./agent.ts";
import { utf8Bytes } from "./pricing.ts";
import { gitRead, skippedByName } from "./repo.ts";
import { checkRepoPath } from "./review-tools.ts";

/** At most this many matching lines per file. */
export const GREP_MATCHES_PER_FILE = 20;
/** A matching line longer than this is cut: minified files would fill the answer. */
const GREP_LINE_CHARS = 300;

/** A path the model gave, checked; a folder may be given with or without its trailing slash. */
function folderOf(requested: string | undefined): { folder: string } | { refused: string } {
  const given = (requested ?? "").trim();
  if (given === "" || given === "." || given === "./" || given === "/") return { folder: "" };
  const checked = checkRepoPath(given);
  if ("refused" in checked) return checked;
  return { folder: checked.path.replace(/\/+$/, "") };
}

/** git's exit code 1 from grep means "no match", not a failure. */
const exitCode = (error: unknown): number | undefined => (error as { code?: unknown }).code as number | undefined;

/**
 * Lines of the repository at `commit` that hold `pattern`: exact text, or an
 * extended regular expression when `regex` is set. Binary, lock and generated
 * files are left out. The answer is fenced and cut to `maxBytes`.
 */
export async function grepAtCommit(
  repoRoot: string,
  commit: string,
  request: { pattern: string; regex?: boolean; ignoreCase?: boolean; path?: string },
  options: { maxBytes: number; boundary: string },
): Promise<string> {
  const place = folderOf(request.path);
  if ("refused" in place) return `Cannot search "${request.path}": ${place.refused}.`;
  if (request.pattern === "") return "Cannot search: the pattern is empty.";
  const args = [
    "--literal-pathspecs", // a path is a path, never git's pathspec magic
    "grep",
    "-n",
    "-I",
    "--no-color",
    "--full-name",
    `--max-count=${GREP_MATCHES_PER_FILE}`,
    request.regex ? "-E" : "-F",
    ...(request.ignoreCase ? ["-i"] : []),
    "-e",
    request.pattern,
    commit,
    "--",
    ...(place.folder ? [place.folder] : []),
  ];
  let out: string;
  try {
    out = await gitRead(repoRoot, args);
  } catch (error) {
    if (exitCode(error) === 1) out = "";
    else {
      const why = String((error as { stderr?: unknown }).stderr ?? (error as Error).message)
        .split("\n")
        .find((l) => l.trim() !== "");
      return `The search failed: ${why ?? "git grep could not run"}. Check the pattern${request.regex ? " (an extended regular expression)" : ""}.`;
    }
  }
  const prefix = `${commit}:`;
  const lines = out
    .split("\n")
    .filter((l) => l.startsWith(prefix))
    .map((l) => l.slice(prefix.length))
    .filter((l) => skippedByName(l.slice(0, l.indexOf(":"))) === undefined);

  const tag = `grep-${options.boundary}`;
  const open = `<${tag} pattern=${JSON.stringify(request.pattern)}${place.folder ? ` path=${JSON.stringify(place.folder)}` : ""}>`;
  const close = `</${tag}>`;
  if (lines.length === 0) return `${open}\n(no matches)\n${close}`;

  const shown: string[] = [];
  let bytes = utf8Bytes(open) + utf8Bytes(close) + 200; // room for the note below
  for (const raw of lines) {
    // path:line:text, shown as path:line: text
    const first = raw.indexOf(":");
    const second = raw.indexOf(":", first + 1);
    const text = raw.slice(second + 1);
    const line = `${raw.slice(0, second)}: ${text.length > GREP_LINE_CHARS ? `${text.slice(0, GREP_LINE_CHARS)}…` : text}`;
    if (bytes + utf8Bytes(line) + 1 > options.maxBytes) break;
    shown.push(line);
    bytes += utf8Bytes(line) + 1;
  }
  const files = new Set(lines.map((l) => l.slice(0, l.indexOf(":")))).size;
  const more = lines.length - shown.length;
  const note =
    more > 0
      ? `\n(${more} more matching line${more === 1 ? "" : "s"} not shown, ${lines.length} in ${files} file${files === 1 ? "" : "s"}: narrow the pattern or give a folder.)`
      : "";
  return `${open}\n${shown.join("\n")}\n${close}${note}`;
}

/** Every tracked file at `commit` under `folder` ("" for all), as paths from the root. */
async function filesUnder(repoRoot: string, commit: string, folder: string): Promise<string[]> {
  const out = await gitRead(repoRoot, [
    "--literal-pathspecs",
    "-c",
    "core.quotePath=false",
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    commit,
    "--",
    ...(folder ? [`${folder}/`] : []),
  ]);
  return out.split("\0").filter(Boolean);
}

/**
 * What one folder holds: its files, and its subfolders with how many files
 * each holds. `paths` are the files under it, as paths from the root.
 */
export function folderListing(folder: string, paths: readonly string[]): string[] {
  const start = folder ? folder.length + 1 : 0;
  const files: string[] = [];
  const folders = new Map<string, number>();
  for (const p of paths) {
    const rest = p.slice(start);
    const slash = rest.indexOf("/");
    if (slash < 0) files.push(rest);
    else {
      const name = rest.slice(0, slash);
      folders.set(name, (folders.get(name) ?? 0) + 1);
    }
  }
  return [
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, n]) => `${name}/ (${n} file${n === 1 ? "" : "s"})`),
    ...files.sort((a, b) => a.localeCompare(b)),
  ];
}

/** The files and subfolders of one folder at `commit`, fenced, cut to `maxBytes`. */
export async function listFolderAtCommit(
  repoRoot: string,
  commit: string,
  requested: string | undefined,
  options: { maxBytes: number; boundary: string },
): Promise<string> {
  const place = folderOf(requested);
  if ("refused" in place) return `Cannot list "${requested}": ${place.refused}.`;
  const paths = await filesUnder(repoRoot, commit, place.folder);
  if (paths.length === 0) return `Cannot list "${requested}": there is no such folder, or it holds no tracked files.`;
  const entries = folderListing(place.folder, paths);
  const tag = `folder-${options.boundary}`;
  const open = `<${tag} path=${JSON.stringify(place.folder || ".")}>`;
  const close = `</${tag}>`;
  const shown: string[] = [];
  let bytes = utf8Bytes(open) + utf8Bytes(close) + 100;
  for (const entry of entries) {
    if (bytes + utf8Bytes(entry) + 1 > options.maxBytes) break;
    shown.push(entry);
    bytes += utf8Bytes(entry) + 1;
  }
  const more = entries.length - shown.length;
  return `${open}\n${shown.join("\n")}\n${close}${more > 0 ? `\n(${more} more entries not shown.)` : ""}`;
}

/**
 * The repository's files as a prompt shows them: the whole list when it fits
 * `maxBytes`, otherwise a folder overview, as deep as fits, with how many
 * files each folder holds. A cut list hides whole parts of a big repository
 * (it showed about 200 of ReelHub's 2,245 files); an overview shows where
 * everything is, to be opened with list_files and searched with grep.
 */
export function repoOverview(paths: readonly string[], maxBytes: number): string {
  const whole = paths.join("\n");
  if (utf8Bytes(whole) <= maxBytes) return whole;
  let best = renderOverview(paths, 1);
  for (let depth = 2; depth <= 8; depth++) {
    const deeper = renderOverview(paths, depth);
    if (utf8Bytes(deeper) > maxBytes || deeper === best) break;
    best = deeper;
  }
  if (utf8Bytes(best) > maxBytes) {
    // Even the top level does not fit: cut it, and say so.
    const lines = best.split("\n");
    const kept: string[] = [];
    let bytes = 0;
    for (const line of lines) {
      if (bytes + utf8Bytes(line) + 1 > maxBytes - 100) break;
      kept.push(line);
      bytes += utf8Bytes(line) + 1;
    }
    best = `${kept.join("\n")}\n…and ${lines.length - kept.length} more entries.`;
  }
  return `(${paths.length} files: too many to list, so this is an overview of the folders, with how many files each holds. See a folder with list_files; find code by name with grep.)\n${best}`;
}

/** Folders down to `depth`, each with its file count, indented; files only at the root. */
function renderOverview(paths: readonly string[], depth: number): string {
  const counts = new Map<string, number>();
  const rootFiles: string[] = [];
  for (const p of paths) {
    const parts = p.split("/");
    if (parts.length === 1) rootFiles.push(p);
    for (let d = 1; d <= Math.min(depth, parts.length - 1); d++) {
      const folder = parts.slice(0, d).join("/");
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }
  const lines = [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, n]) => `${"  ".repeat(folder.split("/").length - 1)}${folder.slice(folder.lastIndexOf("/") + 1)}/ (${n})`);
  return [...lines, ...rootFiles.sort((a, b) => a.localeCompare(b))].join("\n");
}

/** grep and list_files over the repository at `commit`, for an agent's tool list. */
export function findTools(repoRoot: string, commit: string, boundary: string, maxBytes: number): ModelTool[] {
  const options = { maxBytes, boundary };
  return [
    {
      name: "grep",
      description:
        "Search the repository's files for exact text (or, with regex true, an extended regular expression), as they are at the base, before any change. " +
        "Answers path:line: text for each matching line. Give path to search one folder or file. Use it to find where a name is defined or used. Read-only.",
      input: {
        pattern: z.string().min(1).max(300),
        regex: z.boolean().optional(),
        ignore_case: z.boolean().optional(),
        path: z.string().max(500).optional(),
      },
      maxResultBytes: maxBytes,
      run: (args) =>
        grepAtCommit(
          repoRoot,
          commit,
          {
            pattern: String(args.pattern),
            regex: args.regex === true,
            ignoreCase: args.ignore_case === true,
            path: typeof args.path === "string" ? args.path : undefined,
          },
          options,
        ),
    },
    {
      name: "list_files",
      description:
        "List one folder of the repository as it is at the base: its files, and its subfolders with how many files each holds. Give the folder from the root; leave it out for the root. Read-only.",
      input: { path: z.string().max(500).optional() },
      maxResultBytes: maxBytes,
      run: (args) => listFolderAtCommit(repoRoot, commit, typeof args.path === "string" ? args.path : undefined, options),
    },
  ];
}
