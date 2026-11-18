// Reads the change under review: the diff between two refs of a local git
// repository, parsed into files and hunks with exact line numbers.
//
// Everything in a diff is untrusted data: file names, code, comments. This
// module only parses it. It never runs anything from it, and git is called
// without a shell.

import path from "node:path";
import { gitRead, skippedByName } from "./repo.ts";

export interface DiffLine {
  kind: "add" | "del" | "context";
  /** Line number in the old file; absent for added lines. */
  oldLine?: number;
  /** Line number in the new file; absent for deleted lines. */
  newLine?: number;
  text: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** The text after the second @@, usually the enclosing function. */
  section: string;
  lines: DiffLine[];
}

export interface DiffFile {
  /** Path in the new version; for a deleted file, its old path. */
  path: string;
  /** Set when the file was renamed. */
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  hunks: Hunk[];
}

/** Git prints odd file names in C-style quotes; undo the common escapes. */
function unquote(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  return name
    .slice(1, -1)
    .replace(/\\(["\\tn])/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : c));
}

/** "a/src/x.ts" or "b/src/x.ts" from a header line, without the prefix. */
const stripPrefix = (name: string): string => unquote(name).replace(/^[ab]\//, "");

/**
 * Parses `git diff` output (unified format). Pure.
 *
 * Line numbers are exact: `newLine` is the 1-based line in the file at the
 * head ref, which is what a finding has to cite.
 */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: Hunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0; // lines of the old file still expected in this hunk
  let newLeft = 0;

  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      // The paths here are ambiguous when they contain spaces; the ---/+++,
      // rename and "Binary files" lines below are authoritative.
      const match = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+)"|b\/(.+))$/.exec(raw);
      file = {
        path: match ? (match[3] ?? match[4] ?? "") : "",
        status: "modified",
        binary: false,
        hunks: [],
      };
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue; // preamble before the first file

    if (!hunk) {
      if (raw.startsWith("new file mode")) file.status = "added";
      else if (raw.startsWith("deleted file mode")) file.status = "deleted";
      else if (raw.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = unquote(raw.slice("rename from ".length));
      } else if (raw.startsWith("rename to ")) file.path = unquote(raw.slice("rename to ".length));
      else if (raw.startsWith("Binary files ") || raw === "GIT binary patch") file.binary = true;
      else if (raw.startsWith("--- ")) {
        const name = raw.slice(4).replace(/\t.*$/, "");
        if (name !== "/dev/null" && file.status === "deleted") file.path = stripPrefix(name);
      } else if (raw.startsWith("+++ ")) {
        const name = raw.slice(4).replace(/\t.*$/, "");
        if (name !== "/dev/null") file.path = stripPrefix(name);
      }
    }

    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(raw);
    if (header) {
      hunk = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        section: header[5] ?? "",
        lines: [],
      };
      file.hunks.push(hunk);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      oldLeft = hunk.oldLines;
      newLeft = hunk.newLines;
      if (oldLeft === 0 && newLeft === 0) hunk = undefined;
      continue;
    }
    if (!hunk) continue;

    // The header says how many lines the hunk has on each side. Counting them
    // is what tells a deleted line reading "-- x" from a "--- a/file" header,
    // and where the hunk ends.
    const marker = raw[0];
    const body = raw.slice(1);
    if (marker === "+" && newLeft > 0) {
      hunk.lines.push({ kind: "add", newLine: newLine++, text: body });
      newLeft--;
    } else if (marker === "-" && oldLeft > 0) {
      hunk.lines.push({ kind: "del", oldLine: oldLine++, text: body });
      oldLeft--;
    } else if ((marker === " " || raw === "") && oldLeft > 0 && newLeft > 0) {
      // Git writes a blank context line as a single space; tools that strip
      // trailing whitespace turn it into an empty line. Both are context.
      hunk.lines.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text: body });
      oldLeft--;
      newLeft--;
    }
    // Anything else here is "\ No newline at end of file".
    if (oldLeft === 0 && newLeft === 0) hunk = undefined;
  }
  return files;
}

/** New-file line numbers the change adds or rewrites. */
export function addedLines(file: DiffFile): Set<number> {
  const lines = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) if (line.kind === "add") lines.add(line.newLine!);
  }
  return lines;
}

/** Every new-file line the diff shows: added lines and their context. */
export function shownLines(file: DiffFile): Set<number> {
  const lines = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) if (line.newLine !== undefined) lines.add(line.newLine);
  }
  return lines;
}

export type DiffSkip = "binary" | "extension" | "generated" | "deleted";

export interface Change {
  repoRoot: string;
  base: string;
  head: string;
  /** Resolved commits, so a review names exactly what it looked at. */
  baseCommit: string;
  headCommit: string;
  /** The commit both refs grew from; the diff is from here to head. */
  mergeBase: string;
  /** Files a reviewer reads. */
  files: DiffFile[];
  /** Files left out, and why. */
  skipped: { path: string; reason: DiffSkip }[];
  added: number;
  deleted: number;
}

export class DiffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiffError";
  }
}

export async function resolveCommit(root: string, ref: string): Promise<string> {
  // A ref is user input and may come from a PR title or branch name: never let
  // it be read as an option.
  if (ref.startsWith("-") || /[\s\0]/.test(ref) || ref === "") {
    throw new DiffError(`"${ref}" is not a valid git ref.`);
  }
  try {
    return (await gitRead(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
  } catch {
    throw new DiffError(`"${ref}" is not a commit in ${root}.`);
  }
}

/** The repository's absolute root, or a DiffError saying it is not a git repository. Read-only. */
export async function resolveRepo(repoPath: string): Promise<string> {
  const repoRoot = path.resolve(repoPath);
  try {
    await gitRead(repoRoot, ["rev-parse", "--git-dir"]);
  } catch {
    throw new DiffError(`${repoRoot} is not a git repository.`);
  }
  return repoRoot;
}

/**
 * The change from `base` to `head`, as a pull request would show it: what
 * `head` adds since the two diverged. Read-only.
 */
export async function readChange(repoPath: string, base: string, head: string): Promise<Change> {
  const repoRoot = await resolveRepo(repoPath);
  const baseCommit = await resolveCommit(repoRoot, base);
  const headCommit = await resolveCommit(repoRoot, head);
  let mergeBase: string;
  try {
    mergeBase = (await gitRead(repoRoot, ["merge-base", baseCommit, headCommit])).trim();
  } catch {
    throw new DiffError(`${base} and ${head} have no common ancestor.`);
  }

  const text = await gitRead(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    "--unified=3",
    mergeBase,
    headCommit,
    "--",
  ]);

  const files: DiffFile[] = [];
  const skipped: Change["skipped"] = [];
  let added = 0;
  let deleted = 0;
  for (const file of parseDiff(text)) {
    const reason: DiffSkip | undefined = file.binary
      ? "binary"
      : (skippedByName(file.path) ?? (file.status === "deleted" ? "deleted" : undefined));
    if (reason) {
      skipped.push({ path: file.path, reason });
      continue;
    }
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") added++;
        else if (line.kind === "del") deleted++;
      }
    }
    // A pure rename or mode change has nothing to read.
    if (file.hunks.length > 0) files.push(file);
  }
  return { repoRoot, base, head, baseCommit, headCommit, mergeBase, files, skipped, added, deleted };
}

/**
 * The change as the reviewers will see it: per file, each hunk with the
 * new-file line number in front of every line that exists in the new file.
 * Deleted lines carry no number, so they cannot be cited.
 */
export function renderChange(files: DiffFile[]): string {
  const out: string[] = [];
  for (const file of files) {
    out.push(
      `=== ${file.path} (${file.status}${file.oldPath ? `, was ${file.oldPath}` : ""}) ===`,
    );
    for (const hunk of file.hunks) {
      out.push(`@@ new lines ${hunk.newStart}-${hunk.newStart + Math.max(hunk.newLines, 1) - 1}${hunk.section ? ` | ${hunk.section}` : ""} @@`);
      for (const line of hunk.lines) {
        const number = line.newLine === undefined ? "" : String(line.newLine);
        const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        out.push(`${number.padStart(6)} ${sign} ${line.text}`);
      }
    }
    out.push("");
  }
  return out.join("\n");
}

const SKIP_LABELS: Record<DiffSkip, string> = {
  binary: "binary file",
  extension: "lock file, image, font or other non-source file",
  generated: "generated code",
  deleted: "deleted",
};

/**
 * The files of the change the reviewers cannot see, for after the diff. They
 * cannot read them with their tools either, so without this list a reviewer
 * that looks for an EF migration's generated .Designer.cs, say, finds nothing
 * and reports it as missing.
 */
export function renderSkipped(skipped: Change["skipped"]): string {
  if (skipped.length === 0) return "";
  return [
    "=== Not shown: part of this change, but left out of what you can read ===",
    ...skipped.map((s) => `  ${s.path} (${SKIP_LABELS[s.reason]})`),
    "",
  ].join("\n");
}
