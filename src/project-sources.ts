// Where a project comes from (2026-11-29, asked for by Abdulrahman): a folder on this computer, read where it is;
// a copy made from GitHub; or, on the online screen, a copy of a folder uploaded from the browser.
//
// Copies live in DevCrew's own repos folder (config.projects.reposDir) and are the only project folders DevCrew
// writes or removes. A folder read in place is never written, and removing such a project leaves it alone.
// A GitHub copy is made and updated with the read-only token only (decision D5): it is never pushed from.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** Raised for anything the person can fix: the message is shown as it is. */
export class SourceError extends Error {}

/** A project name: what the Projects page shows and the copy's folder name. */
export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** True when `child` is `parent` or inside it. Both are resolved first, so ".." cannot climb out. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Whether a project's folder is one of DevCrew's own copies (made from GitHub or uploaded). */
export const isCopy = (reposDir: string, root: string): boolean => isInside(reposDir, root) && path.resolve(root) !== path.resolve(reposDir);

/** Folders never offered or uploaded: packages, builds, version control, editors. */
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "bin", "obj", "dist", "build", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vs", ".vscode", "coverage", ".dart_tool", "packages"]);

export interface FolderList {
  dir: string;
  /** The folder above, while it is still inside the root; null at the root. */
  parent: string | null;
  folders: { name: string; path: string; git: boolean }[];
}

/** The folders inside `dir`, which must be inside `root`; each says whether it is a git project. */
export async function listFolders(root: string, dir: string = root): Promise<FolderList> {
  const at = path.resolve(dir);
  if (!isInside(root, at)) throw new SourceError(`Only folders inside ${root} are listed.`);
  let entries;
  try {
    entries = await readdir(at, { withFileTypes: true });
  } catch {
    throw new SourceError(`${at} cannot be read.`);
  }
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED_FOLDERS.has(e.name))
    .map((e) => ({ name: e.name, path: path.join(at, e.name), git: existsSync(path.join(at, e.name, ".git")) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { dir: at, parent: path.resolve(at) === path.resolve(root) ? null : path.dirname(at), folders };
}

type Run = (program: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<string>;

/** Runs a program with no shell; its output, or a SourceError with the end of what it said. */
export const run: Run = (program, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(program, args, { cwd: options.cwd, timeout: options.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new SourceError(`${program} failed: ${String(stderr || error.message).trim().slice(-600)}`));
      else resolve(String(stdout));
    });
  });

/**
 * Opens Windows' own "pick a folder" window on this computer and returns the folder chosen, or null when the
 * person closed it. Only for the screen on this computer: on a server it would open where nobody can see it.
 */
export async function pickFolderOnWindows(startAt: string, runProgram: Run = run): Promise<string | null> {
  const quoted = startAt.replace(/'/g, "''");
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Pick a project folder for Your Agentors'",
    "$dialog.ShowNewFolderButton = $false",
    `$dialog.SelectedPath = '${quoted}'`,
    "if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }",
  ].join("; ");
  const chosen = (await runProgram("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { timeoutMs: 10 * 60_000 })).trim();
  return chosen === "" ? null : chosen;
}

/** "owner/name" from a GitHub link or the two words; refuses anything else. */
export function parseGitHubRepo(input: string): { owner: string; repo: string } {
  const text = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = /^(?:https:\/\/github\.com\/)?([\w.-]{1,100})\/([\w.-]{1,100})$/.exec(text);
  if (!m || m[1]!.startsWith(".") || m[2]!.startsWith(".")) throw new SourceError("That is not a GitHub repository: give a link like https://github.com/owner/repo.");
  return { owner: m[1]!, repo: m[2]! };
}

/** git's own options for reading GitHub with the read-only token; nothing when there is no token (a public repository). */
const tokenOptions = (token: string | undefined): string[] =>
  token ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];

const checkBranch = (branch: string) => {
  if (!/^[\w./-]{1,200}$/.test(branch) || branch.startsWith("-") || branch.includes("..")) throw new SourceError(`"${branch}" is not a branch name.`);
  return branch;
};

/**
 * Copies a GitHub repository into DevCrew's own folder as `<reposDir>/<name>`, checked out at `branch`, with a local
 * branch for each of its branches so Review and Implement can pick them. Never overwrites a folder; the token is
 * read-only and passed to git for this call only, never written to the copy's settings.
 */
export async function copyFromGitHub(
  args: { reposDir: string; owner: string; repo: string; name: string; branch?: string; token?: string },
  runProgram: Run = run,
): Promise<string> {
  if (!PROJECT_NAME.test(args.name)) throw new SourceError("A project name can only have letters, digits, dots, dashes and underscores.");
  const dest = path.join(args.reposDir, args.name);
  if (existsSync(dest)) throw new SourceError(`${dest} already exists: pick another name.`);
  await mkdir(args.reposDir, { recursive: true });
  const url = `https://github.com/${args.owner}/${args.repo}.git`;
  const branch = args.branch ? ["--branch", checkBranch(args.branch)] : [];
  try {
    await runProgram("git", [...tokenOptions(args.token), "-c", "credential.helper=", "clone", "--quiet", ...branch, "--", url, dest], { timeoutMs: 15 * 60_000 });
    const remote = await runProgram("git", ["for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin"], { cwd: dest });
    const current = (await runProgram("git", ["branch", "--show-current"], { cwd: dest })).trim();
    for (const b of remote.split("\n").map((s) => s.trim()).filter((s) => s && s !== "HEAD" && s !== current)) {
      if (/^[\w./-]{1,200}$/.test(b)) await runProgram("git", ["branch", "--quiet", "--track", b, `origin/${b}`], { cwd: dest });
    }
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    throw error;
  }
  return dest;
}

/**
 * Brings a GitHub copy up to date with its branch on GitHub: fetch, then move the copy to it. Only for a folder inside
 * DevCrew's own repos folder that was cloned from GitHub; anything else is refused before git runs.
 */
export async function updateCopy(args: { reposDir: string; root: string; token?: string }, runProgram: Run = run): Promise<boolean> {
  if (!isCopy(args.reposDir, args.root)) throw new SourceError("Only DevCrew's own copies are updated from GitHub.");
  const origin = (await runProgram("git", ["remote", "get-url", "origin"], { cwd: args.root }).catch(() => "")).trim();
  if (!/^https:\/\/github\.com\//.test(origin)) return false; // an uploaded copy: nothing to update from
  const branch = checkBranch((await runProgram("git", ["branch", "--show-current"], { cwd: args.root })).trim());
  await runProgram("git", [...tokenOptions(args.token), "-c", "credential.helper=", "fetch", "--quiet", "origin", branch], { cwd: args.root, timeoutMs: 15 * 60_000 });
  await runProgram("git", ["reset", "--quiet", "--hard", "FETCH_HEAD"], { cwd: args.root });
  return true;
}

// ---------------------------------------------------------------- uploads (the online screen)

/** The most one uploaded project may hold, after the browser has left out packages, builds and secrets. */
export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const UPLOAD_MAX_FILES = 20_000;
/** Larger files are left out by the browser, as the indexer skips them anyway. */
export const UPLOAD_FILE_MAX_BYTES = 300 * 1024;

/** A file the browser must never send, by any part of its path: secrets and keys. */
export const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)[^/]*|\.npmrc|\.pypirc|\.netrc)$/i;

/** Checks one uploaded file's path: relative, forward slashes, no "..", nothing skipped or secret. Returns it cleaned. */
export function checkUploadPath(p: string): string {
  const clean = String(p).replace(/^\.\//, "");
  if (clean === "" || clean.length > 400 || clean.startsWith("/") || /\\|:|\0/.test(clean)) throw new SourceError(`"${p}" is not a file path inside the project.`);
  const parts = clean.split("/");
  if (parts.some((s) => s === "" || s === "." || s === "..")) throw new SourceError(`"${p}" is not a file path inside the project.`);
  if (parts.slice(0, -1).some((s) => SKIPPED_FOLDERS.has(s)) || SECRET_FILE.test(clean)) throw new SourceError(`"${p}" is left out of uploads (packages, builds, version control or secrets).`);
  return clean;
}

const uploadsDir = (reposDir: string) => path.join(reposDir, ".uploads");
const uploadDir = (reposDir: string, id: string) => {
  if (!/^[0-9a-f]{16}$/.test(id)) throw new SourceError("There is no such upload.");
  return path.join(uploadsDir(reposDir), id);
};

/** Starts an upload: an empty folder of its own under DevCrew's repos folder. */
export async function startUpload(reposDir: string): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await mkdir(uploadDir(reposDir, id), { recursive: true });
  return id;
}

/** Adds a batch of files to an upload, checking each path, each file's size and the upload's totals. */
export async function addUploadFiles(reposDir: string, id: string, files: { path: string; data: string }[]): Promise<{ files: number; bytes: number }> {
  const dir = uploadDir(reposDir, id);
  if (!existsSync(dir)) throw new SourceError("There is no such upload.");
  const totals = await uploadTotals(dir);
  for (const f of files) {
    const rel = checkUploadPath(f.path);
    const bytes = Buffer.from(String(f.data), "base64");
    if (bytes.length > UPLOAD_FILE_MAX_BYTES) throw new SourceError(`${rel} is over ${UPLOAD_FILE_MAX_BYTES / 1024} KB.`);
    totals.files += 1;
    totals.bytes += bytes.length;
    if (totals.files > UPLOAD_MAX_FILES || totals.bytes > UPLOAD_MAX_BYTES) {
      throw new SourceError(`An upload can hold at most ${UPLOAD_MAX_FILES.toLocaleString("en-US")} files and ${UPLOAD_MAX_BYTES / 1024 / 1024} MB.`);
    }
    const target = path.join(dir, ...rel.split("/"));
    if (!isInside(dir, target)) throw new SourceError(`"${f.path}" is not a file path inside the project.`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  return totals;
}

async function uploadTotals(dir: string): Promise<{ files: number; bytes: number }> {
  const totals = { files: 0, bytes: 0 };
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    totals.files += 1;
    totals.bytes += (await stat(path.join(entry.parentPath, entry.name))).size;
  }
  return totals;
}

/**
 * Finishes an upload: moves it to `<reposDir>/<name>` and makes it a git project with one commit, so Ask, Review and
 * Implement read it like any other. Uploading again replaces the copy with a new commit on top.
 */
export async function finishUpload(reposDir: string, id: string, name: string, runProgram: Run = run): Promise<string> {
  if (!PROJECT_NAME.test(name)) throw new SourceError("A project name can only have letters, digits, dots, dashes and underscores.");
  const dir = uploadDir(reposDir, id);
  if (!existsSync(dir)) throw new SourceError("There is no such upload.");
  if ((await uploadTotals(dir)).files === 0) throw new SourceError("The upload holds no files.");
  const dest = path.join(reposDir, name);
  const git = (...args: string[]) => runProgram("git", ["-c", "user.name=Your Agentors", "-c", "user.email=upload@youragentors.com", "-c", "core.autocrlf=false", ...args], { cwd: dest });
  if (existsSync(dest)) {
    // Uploading again: only an earlier upload may be replaced, never a GitHub copy.
    const origin = (await runProgram("git", ["remote", "get-url", "origin"], { cwd: dest }).catch(() => "")).trim();
    if (origin !== "") throw new SourceError(`${name} is a copy from GitHub: refresh it instead of uploading.`);
    for (const entry of await readdir(dest)) if (entry !== ".git") await rm(path.join(dest, entry), { recursive: true, force: true });
    for (const entry of await readdir(dir)) await rename(path.join(dir, entry), path.join(dest, entry));
    await rm(dir, { recursive: true, force: true });
  } else {
    await rename(dir, dest);
    await git("init", "--quiet", "--initial-branch=main");
  }
  await git("add", "--all");
  await git("commit", "--quiet", "--allow-empty", "-m", `Uploaded on ${new Date().toISOString().slice(0, 10)}`);
  return dest;
}

/** Removes one of DevCrew's own copies. A folder outside the repos folder is never removed: this refuses it. */
export async function removeCopy(reposDir: string, root: string): Promise<void> {
  if (!isCopy(reposDir, root) || path.resolve(root) === path.resolve(uploadsDir(reposDir))) throw new SourceError("Only DevCrew's own copies are removed.");
  await rm(root, { recursive: true, force: true });
}
