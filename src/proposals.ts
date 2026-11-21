// The proposals/ folder: one sub-folder per implement run, written by the
// command line or the screen, read back by the screen and by open-pr.
//
// A proposal is what a person reads before deciding anything: the result,
// the contract, the handoff, the review and the patch. Reading one is
// read-only; the only write here is saveProposal, which creates a new folder
// under proposals/ (git-ignored) and never touches a target repository.

import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** A folder name: <project>-<base commit>-<ISO time with : and . as ->. */
const FOLDER = /^(.+)-([0-9a-f]{7})-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

/** Only a plain folder name; never "..", a path or anything git or a shell would read as more. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export class ProposalNotFound extends Error {
  constructor(id: string) {
    super(`There is no proposal called "${id}".`);
    this.name = "ProposalNotFound";
  }
}

/** Writes a new proposal folder and returns its id (the folder name). Never overwrites one. */
export async function saveProposal(
  proposalsDir: string,
  project: string,
  baseCommit: string,
  files: Record<string, string>,
  now: Date = new Date(),
): Promise<{ id: string; folder: string }> {
  const id = `${project}-${baseCommit.slice(0, 7)}-${now.toISOString().replace(/[:.]/g, "-")}`;
  if (!SAFE_ID.test(id)) throw new Error(`"${id}" is not a usable folder name for a proposal.`);
  const folder = path.join(path.resolve(proposalsDir), id);
  await mkdir(path.dirname(folder), { recursive: true });
  // Not recursive: fails if the folder already exists, so nothing is overwritten.
  await mkdir(folder);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(folder, name), text, { flag: "wx" });
  return { id, folder };
}

/** The draft pull request a proposal became, saved by open-pr's callers once it is open. */
export interface PullRequestRecord {
  url: string;
  branch: string;
  commit: string;
  openedAt: string;
}

/** A person's OK for the files a proposal changed outside its spec (decision D10). */
export interface OutsideAcceptance {
  files: string[];
  acceptedAt: string;
}

/** The OK on record for a proposal folder, or null when there is none. */
export async function readOutsideAcceptance(folder: string): Promise<OutsideAcceptance | null> {
  const text = await readText(folder, "outside-accepted.json");
  return text === undefined ? null : (JSON.parse(text) as OutsideAcceptance);
}

/**
 * Records that a person accepted the files a proposal changed outside its
 * spec, exactly as result.json lists them. Writes only inside the proposal's
 * own folder, once: an acceptance is never overwritten.
 */
export async function acceptOutsideFiles(proposalsDir: string, id: string, now: Date = new Date()): Promise<OutsideAcceptance> {
  const folder = await folderOf(proposalsDir, id);
  const raw = await readText(folder, "result.json");
  if (raw === undefined) throw new ProposalNotFound(id);
  const outside = (JSON.parse(raw) as StoredResult).edits?.outside ?? [];
  if (outside.length === 0) throw new Error("This proposal changes no file outside its spec; there is nothing to accept.");
  if (await readOutsideAcceptance(folder)) throw new Error("These files were already accepted.");
  const record: OutsideAcceptance = { files: outside.map((o) => o.file), acceptedAt: now.toISOString() };
  await writeFile(path.join(folder, "outside-accepted.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return record;
}

/** Records the pull request a proposal became. Fails if one is already recorded: one proposal, one pull request. */
export async function recordPullRequest(folder: string, record: Omit<PullRequestRecord, "openedAt">, now: Date = new Date()): Promise<void> {
  const full: PullRequestRecord = { ...record, openedAt: now.toISOString() };
  await writeFile(path.join(folder, "pr.json"), `${JSON.stringify(full, null, 2)}\n`, { flag: "wx" });
}

interface StoredResult {
  status?: string;
  headline?: string;
  reasons?: string[];
  goal?: string;
  repoRoot?: string;
  base?: string;
  baseCommit?: string;
  costUsd?: number;
  durationMs?: number;
  implementer?: { ok?: boolean; error?: string; toolCalls?: string[] };
  edits?: {
    files?: string[];
    created?: string[];
    refused?: Array<{ file: string; reason: string }>;
    outside?: Array<{ file: string; why: string }>;
  };
  contract?: { passed?: boolean; checks?: Array<Record<string, unknown> & { passed?: boolean }> };
  tests?: Record<string, unknown>;
  review?: {
    counts?: { blocker?: number; "should-fix"?: number; nit?: number };
    issues?: unknown[];
    reviewers?: Array<{ reviewer: string; ok: boolean; error?: string; findings?: number | unknown[] }>;
  };
}

async function folderOf(proposalsDir: string, id: string): Promise<string> {
  if (!SAFE_ID.test(id) || id.includes("..")) throw new ProposalNotFound(id);
  const folder = path.join(path.resolve(proposalsDir), id);
  try {
    if (!(await lstat(folder)).isDirectory()) throw new ProposalNotFound(id);
  } catch {
    throw new ProposalNotFound(id);
  }
  return folder;
}

async function readText(folder: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(folder, name), "utf8");
  } catch {
    return undefined;
  }
}

function startedAt(id: string, fallback: Date): string {
  const m = FOLDER.exec(id);
  return m ? new Date(`${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`).toISOString() : fallback.toISOString();
}

/** The short form the list shows. */
function summary(id: string, result: StoredResult, started: string) {
  const checks = result.contract?.checks ?? [];
  return {
    id,
    project: FOLDER.exec(id)?.[1] ?? id,
    startedAt: started,
    status: result.status ?? "unknown",
    headline: result.headline ?? "",
    goal: result.goal ?? "",
    base: result.base ?? "",
    costUsd: Number(result.costUsd ?? 0),
    durationMs: Number(result.durationMs ?? 0),
    files: result.edits?.files?.length ?? 0,
    checksPassed: checks.filter((c) => c.passed).length,
    checksTotal: checks.length,
    blockers: result.review?.counts?.blocker ?? 0,
  };
}

export type ProposalSummary = ReturnType<typeof summary>;

/** Every proposal folder that holds a result.json, newest first. Folders without one are skipped. */
export async function listProposals(proposalsDir: string): Promise<ProposalSummary[]> {
  let names: string[];
  try {
    names = await readdir(path.resolve(proposalsDir));
  } catch {
    return [];
  }
  const out: ProposalSummary[] = [];
  for (const id of names) {
    if (!SAFE_ID.test(id)) continue;
    const folder = path.join(path.resolve(proposalsDir), id);
    let stat;
    try {
      stat = await lstat(folder);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const raw = await readText(folder, "result.json");
    if (raw === undefined) continue;
    try {
      out.push(summary(id, JSON.parse(raw) as StoredResult, startedAt(id, stat.mtime)));
    } catch {
      continue; // an unreadable result.json is not a proposal the screen can show
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** One proposal, with everything the page shows. */
export async function readProposal(proposalsDir: string, id: string) {
  const folder = await folderOf(proposalsDir, id);
  const raw = await readText(folder, "result.json");
  if (raw === undefined) throw new ProposalNotFound(id);
  const result = JSON.parse(raw) as StoredResult;
  const specText = await readText(folder, "spec.json");
  const patch = await readText(folder, "change.patch");
  const handoff = (await readText(folder, "handoff.md")) ?? "";
  const pr = await readText(folder, "pr.json");
  return {
    ...summary(id, result, startedAt(id, (await lstat(folder)).mtime)),
    reasons: result.reasons ?? [],
    repoRoot: result.repoRoot ?? "",
    baseCommit: result.baseCommit ?? "",
    implementerError: result.implementer?.ok === false ? (result.implementer.error ?? "") : undefined,
    toolCalls: result.implementer?.toolCalls ?? [],
    changedFiles: result.edits?.files ?? [],
    createdFiles: result.edits?.created ?? [],
    refused: result.edits?.refused ?? [],
    /** Files changed outside the spec, each with the implementer's reason; a person must accept them (decision D10). */
    outside: result.edits?.outside ?? [],
    outsideAccepted: await readOutsideAcceptance(folder),
    checks: (result.contract?.checks ?? []).map((c) => ({
      id: String(c.id ?? ""),
      file: String(c.file ?? ""),
      must: String(c.must ?? ""),
      pattern: String(c.pattern ?? ""),
      why: String(c.why ?? ""),
      passed: Boolean(c.passed),
      line: (c.match as { line?: number } | undefined)?.line,
      text: (c.match as { text?: string } | undefined)?.text,
      reason: typeof c.reason === "string" ? c.reason : undefined,
    })),
    review: result.review
      ? {
          counts: result.review.counts ?? {},
          issues: result.review.issues ?? [],
          reviewers: (result.review.reviewers ?? []).map((r) => ({
            reviewer: r.reviewer,
            ok: r.ok,
            error: r.ok ? undefined : r.error,
            findings: Array.isArray(r.findings) ? r.findings.length : Number(r.findings ?? 0),
          })),
        }
      : undefined,
    handoff: handoff.replace(/^# Handoff from the implementer\s*/, "").trim(),
    spec: specText === undefined ? undefined : (JSON.parse(specText) as { goal?: string; files?: string[]; forYou?: string[]; ticket?: string }),
    patch: patch ?? null,
    /** The project's own tests (v3): the verdict and both runs, or "not run" with why. Undefined for proposals made before v3. */
    tests: result.tests as
      | {
          verdict: string;
          ok?: boolean;
          summary: string;
          image?: string;
          command?: string[];
          newFailures?: string[];
          base?: Record<string, unknown>;
          proposal?: Record<string, unknown>;
          /** Every suite's own outcome, when the project has several (v5, E3). */
          suites?: Record<string, unknown>[];
        }
      | undefined,
    pullRequest: pr === undefined ? null : (JSON.parse(pr) as PullRequestRecord),
    // A fix for a devcrew/* pull request (item 4.3) was built in DevCrew's own copy of that branch, so it applies to a
    // checkout of the branch (applyOn), not to the copy.
    applyCommand:
      patch === undefined || !result.repoRoot
        ? null
        : result.base?.startsWith("devcrew/")
          ? `git apply "${path.join(folder, "change.patch")}"`
          : `git -C "${result.repoRoot}" apply "${path.join(folder, "change.patch")}"`,
    applyOn: patch !== undefined && result.base?.startsWith("devcrew/") ? result.base : null,
  };
}

export type ProposalView = Awaited<ReturnType<typeof readProposal>>;
