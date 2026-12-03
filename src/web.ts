// The local screen: a small HTTP server over the same functions the CLI
// calls, plus the static page in web/. No framework and no new dependency.
//
// It is for the loopback address, unless it runs behind a proxy with a public
// address (DEVCREW_WEB_PUBLIC_URL), which needs a password (DEVCREW_WEB_PASSWORD:
// a sign-in page, then a session cookie). Every request must name this server in its Host
// header, and every request that changes something or spends money must come
// from this server's own page (Origin) and carry JSON: another site open in the
// same browser cannot start a review, and a rebinding DNS name cannot read the
// answers.
//
// Like the rest of DevCrew it is suggest-only: it reads repositories, and
// the only things it writes are the index, the run log, the decisions a
// person records about findings, and the limits, keys and tokens a person
// saves on the Settings page into .env. Keys are write-only here: no answer
// ever holds one, only whether it is set and its last four characters.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ActivityLine } from "./activity.ts";
import type { LiveTests } from "./test-progress.ts";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { type CallModel, ModelError } from "./agent.ts";
import { ask } from "./ask.ts";
import { askAnswerView } from "./ask-view.ts";
import { type PlainAnswer, plainAnswer } from "./plain-answer.ts";
import {
  addUploadFiles,
  copyFromGitHub,
  finishUpload,
  isCopy,
  listFolders,
  parseGitHubRepo,
  pickFolderOnWindows,
  PROJECT_NAME,
  removeCopy,
  SourceError,
  startUpload,
  updateCopy,
  UPLOAD_FILE_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_FILES,
} from "./project-sources.ts";
import { BudgetError, spendThisMonth, spentThisMonth } from "./budget.ts";
import { adjustableSettings, changedOverrides, type Config, ConfigError, KeyError, keySettings, reloadConfig, updateKey } from "./config.ts";
import { checkpointInfo, type Db, readCheckpoint, writeCheckpoint } from "./db.ts";
import { checkpointKey, checkpointStore } from "./checkpoint.ts";
import { DiffError, readChange, resolveCommit } from "./diff.ts";
import type { Embedder } from "./embed.ts";
import { describeSuite, type FoundSuite, safePath } from "./detect-tests.ts";
import { indexRepo, type IndexResult } from "./indexer.ts";
import { readConventions, type ReadingOutcome } from "./conventions-reader.ts";
import { approveGroup, decide, GROUP_ORDER, projectWay, type ProjectWay, UnknownRule, type WayGroup } from "./project-way.ts";
import { buildBoxes, currentRecipes, isBuilding, suiteKey } from "./test-boxes.ts";
import { CHOICES, type Choice } from "./decisions.ts";
import { gitRead, readTextFile } from "./repo.ts";
import { EXTRA_ROUNDS, planImplement, proposalFiles, runImplement } from "./implement.ts";
import { adviseFix, FIX_ADVICE_MAX_USD, type FixAdviceInput, prepareFixAdvisor } from "./fix-advisor.ts";
import { specOffersMigrations } from "./edits.ts";
import { FIX_NOTE_CHARS, IMPLEMENTER_TOOL_BYTES, readingToolNames, readingTools } from "./implementer.ts";
import { gitHubPullRequests, OpenPrError, openPr, planOpenPr, type PullRequestApi, type Runner } from "./open-pr.ts";
import { baseRunCache, getTestSuites, parseTestCommand, setProjectTests } from "./project-tests.ts";
import { runInSandbox, type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";
import { acceptOutsideFiles, builtOnFile, chainOf, findReadyChain, listProposals, ProposalNotFound, type ProposalView, readProposal, recordPullRequest, saveProposal } from "./proposals.ts";
import type { EarlierProposal } from "./plan-run.ts";
import { indexSearchTool, prepareReview, REVIEW_TOOL_CALLS, runReview } from "./review.ts";
import { readFileAtCommit } from "./review-tools.ts";
import type { Finding, ReviewerResult } from "./reviewer.ts";
import { type Issue, renderReview, synthesize } from "./synthesize.ts";
import { parseSpec, type Spec, SpecError } from "./spec.ts";
import { prepareSpecWriter, writeSpecDraft } from "./spec-writer.ts";
import { MAX_PLAN_SPECS, PlanReplyUnreadable, preparePlanner, writePlanDraft } from "./planner.ts";
import { loadOverrides, saveOverrides } from "./setting-overrides.ts";
import { nextSteps } from "./next-steps.ts";
import { runPlanSpecs } from "./plan-run.ts";
import { createGitHubReader, GitHubError, type GitHubReader } from "./github.ts";
import { createGitHubSignIn, createTokenKeeper, SignInAgainError, SignInError } from "./github-sign-in.ts";
import { createPersonMoney, PEOPLE_SHARE, spendByPerson, startsAgain } from "./person-money.ts";
import {
  claimProject,
  forgetTokens,
  isBlocked,
  listPeople,
  personMarks,
  mayUseTestBoxes,
  OWNER,
  ownerKey,
  ownerOfProject,
  ProjectTaken,
  projectOwners,
  saveTokens,
  setBlocked,
  setTrusted,
  type Who,
} from "./people.ts";

/**
 * A route of the screen's API (G5): whose it is, said on every route. "owner-only": the owner's alone (Settings, keys,
 * limits, folders on the server, uploads, People); a person gets 403. "theirs": anyone signed in, on their own things
 * only; another person's thing answers 404. GitHub work is done with the asker's own access (gitHubFor, G7).
 */
export interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  whose: "owner-only" | "theirs";
  run: (match: RegExpMatchArray, request: IncomingMessage, url: URL, who: Who) => Promise<unknown>;
}
import { checkLabel, issuesForIntake, projectRepository } from "./issue-intake.ts";
import { fetchPrBranch, PrBranchError, type PrBranchOptions, repoForBase, sameTree, stackProposals } from "./pr-branch.ts";
import { PrFixError, preparePrFix } from "./pr-fix.ts";
import { JOBS_DIR, loadJobs, saveJob } from "./job-store.ts";
import { createLearnApi, LearnError } from "./learn-api.ts";
import type { ImplementArgs, ImplementRun, WritePlanArgs, WrittenPlan } from "./lesson-run.ts";
import { estimates, type JobStep, loadStepHistory, median, plannedSteps, type Progress, progressOf, recordStepTimes, STEP_LABELS } from "./progress.ts";
import type { ReviewTracer } from "./trace.ts";


export interface WebDeps {
  db: Db;
  config: Config;
  callModel: CallModel;
  /** Loads the embedding model; called once, when a job first needs it. */
  loadEmbedder: () => Promise<Embedder>;
  tracer?: ReviewTracer;
  /** The directory holding index.html, icons.js, app.js and app.css. */
  staticDir: string;
  /** The .env file the Settings page edits. Defaults to .env in the working directory. */
  envFile?: string;
  /** Where implement writes its proposal folders. Defaults to proposals/ in the working directory. */
  proposalsDir?: string;
  /** How open-pr runs git; tests give a fake. */
  openPrRunner?: Runner;
  /** How open-pr checks its token, pushes and opens the draft (decision D18); tests give a fake. Defaults to GitHub with the asker's own access (gitHubFor). */
  pullRequests?: PullRequestApi;
  /** How the sandbox runs a project's tests; tests give a fake. */
  sandboxRun?: (request: SandboxRequest) => Promise<SandboxResult>;
  /** How a scan's test boxes are built (decision D14); tests give a fake. */
  buildBoxes?: typeof buildBoxes;
  /** Reads GitHub (read-only); tests give a fake. Defaults to src/github.ts with config.github. */
  github?: GitHubReader;
  /** Where DevCrew keeps its copies of its pull requests' branches (item 4.3); tests give their own folder and a local "GitHub". */
  prBranches?: PrBranchOptions;
  /** Where stacked starting points are kept (decision D11); DevCrew's .cache/stacks unless a test gives its own. */
  stacksDir?: string;
  /** Where the screen's jobs are kept across restarts; DevCrew's .cache/jobs unless a test gives its own. */
  jobsDir?: string;
  /** Where lessons are kept (Mentor v1); DevCrew's .cache/lessons unless a test gives its own. */
  lessonsDir?: string;
  /** Where lessons' copies of the practice project are made; DevCrew's .cache/practice unless a test gives its own. */
  practiceCopies?: string;
  /** How a lesson's implement run is made; the real pipeline unless a test gives a fake. */
  lessonImplement?: (args: ImplementArgs) => Promise<ImplementRun>;
  /** How a project lesson's plan is drafted (Mentor v2); the real spec writer unless a test gives a fake. */
  lessonWritePlan?: (args: WritePlanArgs) => Promise<WrittenPlan>;
  /** How the Ask page answers a question; the real Librarian (src/ask.ts) unless a test gives a fake. */
  ask?: typeof ask;
  /** The rules reader after an index (the project's way, W4); a fake in tests. */
  readConventions?: typeof readConventions;
  /** The plain version of an answer (src/plain-answer.ts); injected in tests. */
  plain?: typeof plainAnswer;
  /** Opens the folder window on this computer; Windows' own unless a test gives a fake. */
  pickFolder?: (startAt: string) => Promise<string | null>;
  /** Copies a GitHub repository into the repos folder; git unless a test gives a fake. */
  copyFromGitHub?: typeof copyFromGitHub;
  /** Brings one of DevCrew's copies up to date from GitHub; git unless a test gives a fake. */
  updateCopy?: typeof updateCopy;
  /** Where sign-in with GitHub talks to (decision D19): github.com and config.github.apiUrl unless a test gives a stand-in, and its clock. */
  gitHubSignIn?: { webUrl: string; apiUrl: string; now?: () => number };
}

/** The most one batch of an upload may hold, as JSON (base64 adds about a third). */
export const UPLOAD_BATCH_BYTES = 8 * 1024 * 1024;

/** The longest question the Ask page takes. */
export const ASK_QUESTION_MAX = 2000;

/** A refusal with the HTTP status to send. The message is shown to the person. */
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether a request may be served at all. Returns the reason it may not.
 * `allowedHosts` are the host:port names this server answers to, and
 * `allowedOrigins` the pages it accepts changes from.
 */
export function refusal(
  method: string,
  headers: { host?: string; origin?: string; "content-type"?: string },
  allowedHosts: readonly string[],
  allowedOrigins: readonly string[] = allowedHosts.map((host) => `http://${host}`),
): string | undefined {
  if (!headers.host || !allowedHosts.includes(headers.host.toLowerCase())) {
    return "this server only answers to its own local address";
  }
  if (method === "GET" || method === "HEAD") return undefined;
  if (method !== "POST") return "only GET and POST are supported";
  if (!headers.origin || !allowedOrigins.includes(headers.origin)) {
    return "changes are only accepted from this server's own page";
  }
  if (!(headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    return "changes must be sent as JSON";
  }
  return undefined;
}

/** The cookie that holds a signed-in session (decision D8). */
const SESSION_COOKIE = "devcrew_session";
/** How long a sign-in lasts. Sessions live in memory, so a restart (a deploy) also ends them. */
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
/** Wrong passwords allowed per minute, from everyone together; past that, sign-in is refused until the minute is over. */
const WRONG_PASSWORDS_PER_MINUTE = 10;

/** Whether a typed password is the screen's. Compared in constant time, through hashes of equal length. */
export function passwordMatches(given: string, password: string): boolean {
  const hash = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(hash(given), hash(password));
}

/** A cookie's value in a Cookie header, if it is there. */
export function cookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

/** The session token in a Cookie header, if there is one. */
export function sessionToken(cookieHeader: string | undefined): string | undefined {
  return cookieValue(cookieHeader, SESSION_COOKIE);
}

/**
 * The cookie that holds a started sign-in with GitHub's `state` for its 10 minutes (decision D19). SameSite=Lax, not
 * Strict: GitHub's trip back is a visit from another site, and a Strict cookie would stay behind. It holds nothing
 * but the `state`, which is good for one try.
 */
const STATE_COOKIE = "devcrew_github_state";

/**
 * A page that moves on to `target` by itself (decision D19), for the end of a trip to GitHub. Not a redirect: the
 * browser came from github.com, and it does not send a SameSite=Strict cookie on a redirect that began on another
 * site, so a redirect would show the sign-in page again. The targets are DevCrew's own fixed addresses.
 */
function movingOn(response: ServerResponse, target: string, cookies: string[]): void {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...(cookies.length ? { "Set-Cookie": cookies } : {}) });
  response.end(
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="robots" content="noindex">\n` +
      `<meta http-equiv="refresh" content="0;url=${target}">\n<title>Your Agentors</title>\n</head>\n` +
      `<body>\n<p><a href="${target}">Continue to Your Agentors</a></p>\n</body>\n</html>\n`,
  );
}

/** A `runs` row of kind "review", as the database returns it. */
export interface ReviewRow {
  id: string | number;
  repo: string | null;
  started_at: Date | string;
  duration_ms: number;
  cost_usd: string | number;
  ok: boolean;
  detail: {
    repoRoot?: string;
    base?: string;
    head?: string;
    baseCommit?: string;
    headCommit?: string;
    files?: number;
    added?: number;
    deleted?: number;
    model?: string;
    review?: { issues?: Issue[] };
    reviewers?: Array<{ reviewer: string; ok: boolean; error?: string; findings?: Finding[] }>;
  };
}

const key = (file: string, line: number): string => `${file}:${line}`;

/**
 * A stored review as the screen shows it: the issues that were in the review,
 * the findings left out for low confidence (shown, never hidden), and what
 * the person has decided so far.
 */
export function reviewView(row: ReviewRow, minConfidence: number, decisions: Record<string, Choice> = {}) {
  const { detail } = row;
  const issues = detail.review?.issues ?? [];
  const inReview = new Set(issues.map((issue) => key(issue.file, issue.line)));
  const findings = (detail.reviewers ?? []).flatMap((r) => r.findings ?? []);
  const unsure = synthesize(findings, minConfidence)
    .leftOut.filter((l) => l.reason === "low confidence" && !inReview.has(key(l.finding.file, l.finding.line)))
    .map((l) => l.finding);
  const count = (severity: string) => issues.filter((issue) => issue.severity === severity).length;
  return {
    id: Number(row.id),
    // Stored runs hold the path of the machine that ran them, often Windows;
    // win32's basename splits on both separators, so this works on Linux too.
    project: row.repo ?? path.win32.basename(detail.repoRoot ?? ""),
    base: detail.base ?? "",
    head: detail.head ?? "",
    startedAt: new Date(row.started_at).toISOString(),
    durationMs: row.duration_ms,
    costUsd: Number(row.cost_usd),
    ok: row.ok,
    files: detail.files ?? 0,
    added: detail.added ?? 0,
    deleted: detail.deleted ?? 0,
    counts: { blocker: count("blocker"), shouldFix: count("should-fix"), nit: count("nit"), unsure: unsure.length },
    reviewers: (detail.reviewers ?? []).map((r) => ({
      reviewer: r.reviewer,
      ok: r.ok,
      error: r.ok ? undefined : r.error,
      findings: (r.findings ?? []).length,
    })),
    issues,
    unsure,
    decisions,
  };
}

/** The most activity lines a job keeps for the screen. */
const ACTIVITY_LINES = 300;

interface Job {
  id: string;
  kind: "review" | "refresh" | "pr" | "spec" | "implement" | "plan" | "plan-run";
  project: string;
  /** Whose job it is (G5): ownerKey of who started it. Jobs from before sign-in with GitHub have none: the owner's. */
  owner?: string;
  state: "running" | "done" | "failed";
  /** One line for the person: what is happening, or what went wrong. */
  message: string;
  /**
   * A plan that failed because no try's reply could be read: what the planner wrote (its start, and where it broke),
   * shown on the job's page so the person can see it without opening the database (2026-12-02). The model's text:
   * shown as text only.
   */
  reply?: string;
  /** What the job is doing, in plain words, as it goes: stages and tool calls, newest last (src/activity.ts). */
  activity?: { at: string; text: string; stage?: boolean }[];
  /** What the job has spent so far, while it runs. */
  spentSoFarUsd?: number;
  /**
   * The test step of each change the job is testing, by spec name ("" for a single change): each suite's runs,
   * counts and failing tests, as they go (src/test-progress.ts). Test names and messages are the project's: text only.
   */
  tests?: Record<string, LiveTests>;
  startedAt: string;
  /** The review's run id, once it has finished. */
  reviewId?: number;
  /** After an index (W9): the project's suggested rules waiting to be checked, in all and by group. */
  way?: { toCheck: number; groups: [string, number][] };
  /** For a pr job: the proposal, and once it is open, the draft pull request and its branch. */
  proposalId?: string;
  prUrl?: string;
  branch?: string;
  /** For a spec job: the draft to read and edit, with the base it was drafted at. */
  draft?: { project: string; base: string; spec: Spec; notes: string; removed: { entry: string; reason: string }[] };
  /** For a plan job: the drafted specs, in order, for the person to edit and approve one by one. */
  plan?: {
    project: string;
    base: string;
    specs: { number: number; after: number[]; spec: Spec; removed: { entry: string; reason: string }[] }[];
    shared: { entry: string; specs: number[] }[];
    notes: string;
    /**
     * The person's work on the plan so far, as the plan page last sent it: each spec as edited (answers included)
     * and which are approved, with what each may cost. Kept on disk with the job, so a restart loses none of it.
     */
    saved?: { specs: { number: number; spec: unknown }[]; approved: Record<string, unknown> };
  };
  /** For a plan-run job: each approved spec's result, with its proposal once saved. */
  results?: { name: string; state: string; status?: string; headline: string; proposalId?: string; costUsd: number }[];
  /** For a plan-run job: what the plan spent, of its total. */
  spentUsd?: number;
  totalUsd?: number;
  /** What the job was asked to do, for an implement or plan run: to start it again from its saved steps (2026-11-22). */
  request?: { route: "plans/run" | "implement" | "fix"; body: Record<string, unknown> };
  /** For a fix run (the proposal page's "Fix it", 2026-11-23): the proposal it fixes. */
  fixes?: string;
  /** It was running when DevCrew stopped (src/job-store.ts). */
  cutOff?: boolean;
  /** The cut-off job this one carries on, and the job that carried this one on. */
  carriedFrom?: string;
  carriedOnBy?: string;
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
};

async function readJson(request: IncomingMessage, limitBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "The request is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "The request must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

const text = (body: Record<string, unknown>, name: string): string => {
  const value = body[name];
  if (typeof value !== "string" || value.trim() === "" || value.length > 400) {
    throw new HttpError(400, `"${name}" is missing.`);
  }
  return value.trim();
};

/** What the fix advisor reads of a proposal: its spec, why it is not ready, and every round (2026-11-23). */
function adviceInput(view: ProposalView): FixAdviceInput {
  type StoredIssue = { severity?: string; file?: string; line?: number; title?: string; notes?: { explanation?: string; suggestion?: string }[] };
  const order = ["blocker", "should-fix", "nit"];
  const issues = ((view.review?.issues ?? []) as StoredIssue[])
    .map((i) => ({
      severity: String(i.severity ?? "nit"),
      file: String(i.file ?? ""),
      line: Number(i.line ?? 0),
      title: String(i.title ?? ""),
      explanation: String(i.notes?.[0]?.explanation ?? ""),
      suggestion: String(i.notes?.[0]?.suggestion ?? ""),
    }))
    .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  return {
    goal: view.spec?.goal ?? view.goal,
    files: view.spec?.files ?? [],
    migrations: specOffersMigrations(view.spec?.files ?? []),
    forYou: view.spec?.forYou ?? [],
    reasons: view.reasons,
    findings: issues.slice(0, 8),
    failedChecks: view.checks.filter((c) => !c.passed).map(({ id, file, must, pattern, why }) => ({ id, file, must, pattern, why })),
    ...(view.tests && view.tests.ok === false ? { tests: view.tests.summary } : {}),
    rounds: view.rounds.map(({ round, asked, reasons, refused, stopped, handoff }) => ({ round, asked, reasons, refused, stopped, handoff })),
  };
}

/** A longer text a person wrote, such as a ticket. */
const longText = (body: Record<string, unknown>, name: string, max: number): string => {
  const value = body[name];
  if (typeof value !== "string" || value.trim() === "") throw new HttpError(400, `"${name}" is missing.`);
  if (value.length > max) throw new HttpError(400, `"${name}" is longer than ${max} characters; split it into smaller tickets.`);
  return value.trim();
};

/** The spec the person approved on the screen, checked like a spec file. A draft (with its "draft" line) is refused. */
const approvedSpec = (body: Record<string, unknown>): Spec => parseSpec(body.spec, "The spec");

/** The usual names of a project's main branch, newest first wins. */
const TRUNKS = ["main", "master", "dev", "develop"];

/** A git ref a person typed or picked. Never starts with "-", so it cannot be read as an option. */
const ref = (body: Record<string, unknown>, name: string): string => {
  const value = text(body, name);
  if (value.startsWith("-") || /[\s\0]/.test(value)) throw new HttpError(400, `"${name}" is not a branch name.`);
  return value;
};

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  // The screen in English or Arabic (loaded first, in <head>).
  "/i18n.js": { file: "i18n.js", type: "text/javascript; charset=utf-8" },
  // The icons and the bot, drawn as SVG by script (loaded before app.js).
  "/icons.js": { file: "icons.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

/** All that a person who has not signed in may load, when the screen has a password: the sign-in page at "/". */
const SIGN_IN_STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "sign-in.html", type: "text/html; charset=utf-8" },
  "/sign-in.js": { file: "sign-in.js", type: "text/javascript; charset=utf-8" },
  "/sign-in.css": { file: "sign-in.css", type: "text/css; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  // The sign-in page in English or Arabic: words only, no data.
  "/i18n.js": { file: "i18n.js", type: "text/javascript; charset=utf-8" },
  // The bot beside the name: drawings only, no data.
  "/icons.js": { file: "icons.js", type: "text/javascript; charset=utf-8" },
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self'; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** The request handler, and the jobs it runs. One job at a time: they share the budget and the CPU. */
/** How many lines are shown around an example's line on the project's way page (W9). */
const EXAMPLE_AROUND = 2;

/**
 * The project's way with the lines each example points to (W9), read from the project as the index reads it, two
 * lines either side. Only a rule's own example paths are read, and only safe relative ones (detect-tests' safePath);
 * a file gone since is shown without lines. The text is the project's: the page shows it as text, never as HTML.
 */
export async function withLines(root: string, way: ProjectWay): Promise<ProjectWay & { lines: Record<string, { n: number; text: string; hit: boolean }[]> }> {
  const lines: Record<string, { n: number; text: string; hit: boolean }[]> = {};
  const files = new Map<string, string[] | undefined>();
  for (const rule of [...way.toCheck, ...way.approved, ...way.rejected]) {
    for (const { path: file, line } of rule.examples) {
      const key = `${file}:${line}`;
      if (key in lines || !safePath(file)) continue;
      if (!files.has(file)) {
        const read = await readTextFile(root, file);
        files.set(file, "text" in read ? read.text.replace(/\r\n?/g, "\n").split("\n") : undefined);
      }
      const text = files.get(file);
      if (!text || line < 1 || line > text.length) continue;
      const from = Math.max(1, line - EXAMPLE_AROUND);
      const to = Math.min(text.length, line + EXAMPLE_AROUND);
      lines[key] = text.slice(from - 1, to).map((t, i) => ({ n: from + i, text: t.slice(0, 300), hit: from + i === line }));
    }
  }
  return { ...way, lines };
}

/**
 * The project's way (W4): the rules reader's outcome as the last sentence of an index job, in words the screen has
 * the Arabic for (web/i18n.js). How many rules wait for the person; that nothing new was read; or why none were.
 */
export function readingSentence(outcome: ReadingOutcome): string {
  if (outcome.status === "read") return ` Rules suggested for you to check: ${outcome.reading.rules.length}.`;
  if (outcome.status === "kept") return " No new rules to read: nothing they depend on changed.";
  return ` Rules not read: ${outcome.why}`;
}

/**
 * After a scan (decision D14), the test boxes of the suites it found: built in the background (the only step with the
 * internet on), and the Projects page shows how each one is doing. Where test boxes are off (DEVCREW_TEST_BOXES: the
 * online screen without its own Docker), none is tried, so none fails telling the person to start Docker Desktop
 * (2026-11-30). Returns the sentence the scan's job ends with.
 */
export function boxesAfterScan(boxes: boolean, suites: number, build: () => void): string {
  if (suites === 0) return "";
  if (!boxes) return ` Its tests were found (${suites}), but they are not run: test boxes are turned off on this screen.`;
  build();
  return ` Its test boxes are being built in the background (${suites}); the Projects page shows how each one is doing.`;
}

export function createApp(deps: WebDeps, allowedHosts: readonly string[], allowedOrigins?: readonly string[]) {
  const { db } = deps;
  // Fixed at start: the Settings page cannot change the sign-in.
  const password = deps.config.web.password;
  // Behind an https address the cookie is never sent over plain http.
  const secureCookie = deps.config.web.publicUrl?.startsWith("https:") ?? false;
  /** Signed-in sessions: a random token per sign-in, when it ends, and whose it is (decision D19). */
  const sessions = new Map<string, { ends: number; who: Who }>();
  /** When each wrong password of the last minute was typed. */
  const wrongPasswords: number[] = [];

  /** Whose session the request belongs to; undefined when it has none. Always the owner when the screen has no password. */
  function whoIs(request: IncomingMessage): Who | undefined {
    if (password === undefined) return OWNER;
    const token = sessionToken(request.headers.cookie);
    const session = token === undefined ? undefined : sessions.get(token);
    if (token === undefined || session === undefined) return undefined;
    if (session.ends > Date.now()) return session.who;
    sessions.delete(token);
    return undefined;
  }

  /** Starts a session for `who`: returns its cookie, which scripts cannot read, sent only to this site. */
  function startSession(who: Who): string {
    const now = Date.now();
    for (const [token, session] of sessions) if (session.ends <= now) sessions.delete(token);
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { ends: now + SESSION_MS, who });
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secureCookie ? "; Secure" : ""}`;
  }

  // Sign in with GitHub (decision D19), when the App is set up: GitHub sends people back to this screen's own address.
  const githubApp = deps.config.githubApp;
  const gitHubSignIn = githubApp
    ? createGitHubSignIn({
        clientId: githubApp.clientId,
        clientSecret: githubApp.clientSecret,
        callbackUrl: `${deps.config.web.publicUrl ?? `http://localhost:${deps.config.web.port}`}/auth/github/callback`,
        apiUrl: deps.gitHubSignIn?.apiUrl ?? deps.config.github.apiUrl,
        ...(deps.gitHubSignIn ? { webUrl: deps.gitHubSignIn.webUrl } : {}),
        ...(deps.gitHubSignIn?.now ? { now: deps.gitHubSignIn.now } : {}),
      })
    : undefined;
  /** Hands out a person's GitHub token right before a GitHub call, refreshed when it ends within 5 minutes (G4). */
  const keeper =
    gitHubSignIn && githubApp
      ? createTokenKeeper({ db, app: githubApp, signIn: gitHubSignIn, ...(deps.gitHubSignIn?.now ? { now: deps.gitHubSignIn.now } : {}) })
      : undefined;
  /** The session cookie emptied, so the browser drops it. */
  const clearedSession = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie ? "; Secure" : ""}`;

  /**
   * Ends all of a person's sessions, takes the App's access away at GitHub and forgets their tokens (decision D19): on
   * "Sign out everywhere and forget my GitHub", and on Block. Their work stays. Sessions end first, so nothing new
   * starts while GitHub is asked; a GitHub that cannot be reached is said in the log, and the tokens are forgotten anyway.
   */
  async function forgetGitHub(githubId: number): Promise<void> {
    for (const [token, session] of sessions) if (session.who.kind === "person" && session.who.githubId === githubId) sessions.delete(token);
    if (gitHubSignIn && keeper) {
      const token = await keeper.tokenFor(githubId).catch(() => undefined);
      if (token !== undefined && !(await gitHubSignIn.revokeGrant(token))) {
        console.error(`[web] GitHub could not be asked to take the App's access away from person ${githubId}; their tokens are forgotten here anyway.`);
      }
    }
    await forgetTokens(db, githubId);
  }

  /** The state cookie: set for 10 minutes, or cleared (an empty value, 0 seconds). Only for /auth/github. */
  const stateCookie = (state: string, seconds: number) =>
    `${STATE_COOKIE}=${state}; Path=/auth/github; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secureCookie ? "; Secure" : ""}`;

  /**
   * Sign in with GitHub's three addresses, open before sign-in (decision D19). Returns false when the address is not
   * one of them, or the App is not set up. A sign-in that stops goes back to the sign-in page with a short word for
   * why (#signin=…), and the reason in plain words in the server's log; never a token, code or secret.
   */
  async function gitHubRoute(url: URL, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    if (!gitHubSignIn || !githubApp) return false;
    if (url.pathname === "/auth/github") {
      try {
        const started = gitHubSignIn.start();
        response.writeHead(302, { Location: started.url, "Set-Cookie": stateCookie(started.state, 600), "Cache-Control": "no-store" });
        response.end();
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        console.error(`[web] Sign in with GitHub not started: ${error.message}`);
        movingOn(response, `/#signin=${error.reason}`, []);
      }
      return true;
    }
    if (url.pathname === "/auth/github/callback") {
      const cookies = [stateCookie("", 0)];
      let target = "/";
      try {
        const { person, tokens } = await gitHubSignIn.finish(url.searchParams, cookieValue(request.headers.cookie, STATE_COOKIE));
        if (await isBlocked(db, person.githubId)) {
          // Blocked by the owner on Settings: the token is taken back at once and nothing is kept.
          await gitHubSignIn.revoke(tokens.access);
          throw new SignInError("blocked", `GitHub account ${person.login} (${person.githubId}) is blocked here; its token was revoked.`);
        }
        await saveTokens(db, githubApp, person, tokens);
        cookies.push(startSession({ kind: "person", githubId: person.githubId, login: person.login }));
      } catch (error) {
        // Only the message: a database error's other fields may quote the row it refused.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[web] Sign in with GitHub stopped: ${message}`);
        target = `/#signin=${error instanceof SignInError ? error.reason : "failed"}`;
      }
      movingOn(response, target, cookies);
      return true;
    }
    if (url.pathname === "/auth/github/installed") {
      // Where GitHub sends a person after they install the App or change its repositories. What GitHub adds to the
      // address (installation_id, setup_action) is not read: the Projects page asks GitHub itself.
      movingOn(response, "/#/projects", []);
      return true;
    }
    return false;
  }

  /** Checks the typed password and, when it is right, starts a session in a cookie the page's scripts cannot read. */
  async function signIn(request: IncomingMessage, response: ServerResponse, screenPassword: string): Promise<void> {
    const now = Date.now();
    while (wrongPasswords.length > 0 && wrongPasswords[0]! <= now - 60_000) wrongPasswords.shift();
    if (wrongPasswords.length >= WRONG_PASSWORDS_PER_MINUTE) {
      throw new HttpError(429, "Too many wrong passwords. Wait a minute, then try again.");
    }
    const given = (await readJson(request)).password;
    if (typeof given !== "string" || !passwordMatches(given, screenPassword)) {
      wrongPasswords.push(now);
      throw new HttpError(401, "That is not the password.");
    }
    response.setHeader("Set-Cookie", startSession(OWNER));
    json(response, 200, { signedIn: true });
  }
  const envFile = deps.envFile ?? ".env";
  const proposalsDir = deps.proposalsDir ?? "proposals";
  // Replaced when the Settings page changes a limit; a job already running
  // keeps the limits it started with.
  let config = deps.config;
  // Whose money each model call spends (decision D19, G6): the owner's as it is; a person's checked, reserved and kept
  // around every call. This is the one place the CallModel the screen was given is used: everything below asks
  // money.callModelFor (src/boundaries.test.ts).
  const money = createPersonMoney({ db, config: () => config, callModel: deps.callModel });
  const jobs = new Map<string, Job>();
  // Jobs are kept on disk (src/job-store.ts), so a restart loses no draft, plan or approval. Those of earlier runs
  // come back as soon as they are read; every request that reads a job waits for that.
  const jobsDir = deps.jobsDir ?? JOBS_DIR;
  const loaded = loadJobs<Job>(jobsDir).then((list) => {
    for (const job of list) if (!jobs.has(job.id)) jobs.set(job.id, job);
  });
  // The project names of proposals and jobs from before sign-in with GitHub are the owner's (G5): claimed for the owner
  // once, so no person can take one and see what was made under it. A failure is said in the log.
  const oldNamesClaimed = loaded
    .then(async () => {
      const names = new Set([...jobs.values()].filter((job) => job.owner === undefined).map((job) => job.project));
      for (const p of await listProposals(proposalsDir).catch(() => [])) names.add(p.project);
      if (names.size > 0) {
        await db.query("INSERT INTO project_owners (name, owner) SELECT unnest($1::text[]), 'owner' ON CONFLICT (name) DO NOTHING", [[...names]]);
      }
    })
    .catch((error: unknown) => console.error(`[web] Could not keep the older project names as the owner's: ${(error as Error).message}`));
  /** Writes a job's state to disk. A failure is said in the server's log; the job itself goes on. */
  const persist = (job: Job) =>
    saveJob(jobsDir, job).catch((error: unknown) => console.error(`Could not keep job ${job.id} on disk: ${(error as Error).message}`));
  let embedder: Promise<Embedder> | undefined;
  const embed = (): Promise<Embedder> => (embedder ??= deps.loadEmbedder());

  const running = (): Job | undefined => [...jobs.values()].find((job) => job.state === "running");

  /** Each job's steps and what they are expected to take (src/progress.ts); kept beside the job, not sent as it is. */
  const meters = new Map<string, { steps: JobStep[]; planned: string[]; expected: Map<string, number>; count?: Progress["count"] }>();

  /** Starts a step of a job: the one before it ends now. */
  const beginStep = (job: Job, step: string, label?: string) => {
    const meter = meters.get(job.id);
    if (!meter) return;
    const now = new Date().toISOString();
    const last = meter.steps.at(-1);
    if (last && !last.endedAt) last.endedAt = now;
    meter.steps.push({ step, label: label ?? STEP_LABELS[step] ?? step, startedAt: now });
  };

  /** Keeps what a job is doing for the screen: its last ACTIVITY_LINES lines, and what it has spent; a stage is also its message. */
  const watching = (job: Job) => ({
    onActivity: (line: ActivityLine) => {
      const list = (job.activity ??= []);
      list.push({ at: new Date().toISOString(), ...line });
      if (list.length > ACTIVITY_LINES) list.splice(0, list.length - ACTIVITY_LINES);
      if (line.stage) job.message = line.text;
      if (line.stage && line.step) beginStep(job, line.step);
    },
    onSpent: (usd: number) => void (job.spentSoFarUsd = usd),
    onTests: (live: LiveTests) => void ((job.tests ??= {})[live.agent ?? ""] = structuredClone(live)),
  });

  /**
   * What each step usually takes, for a new job: the step times of earlier jobs; for a job with one step and no step
   * times yet, the run log's durations of the same work. Fills the job's meter when ready; until then it has none.
   */
  const RUN_KIND: Record<string, string> = { spec: "implement-spec", plan: "implement-plan", review: "review" };
  async function loadExpected(job: Job): Promise<void> {
    const meter = meters.get(job.id);
    if (!meter) return;
    const expected = estimates(await loadStepHistory(db, job.kind), job.project);
    const runKind = RUN_KIND[job.kind];
    if (!expected.has(job.kind) && runKind) {
      const found = await db.query(
        "SELECT repo, duration_ms FROM runs WHERE kind = $1 AND ok ORDER BY id DESC LIMIT 50",
        [runKind],
      );
      const fromRuns = estimates(found.rows.map((r: { repo: string | null; duration_ms: number }) => ({ repo: r.repo ?? "", step: job.kind, ms: Number(r.duration_ms) })), job.project);
      const value = fromRuns.get(job.kind);
      if (value !== undefined) expected.set(job.kind, value);
    }
    meter.expected = expected;
  }

  /** Windows' folder window opens on the computer the screen runs on: only for the local screen on Windows, or a test's fake. */
  const pickFolderHere = (): boolean => config.web.publicUrl === undefined && (deps.pickFolder !== undefined || process.platform === "win32");

  /** Whether a job is `who`'s (G5). */
  const jobIsMine = (job: Job, who: Who) => (job.owner ?? "owner") === ownerKey(who);

  /**
   * Refuses while another job runs: one at a time on the screen (decision G-D4). A person waiting is never told whose
   * job it is, its kind or its project (G8); the owner, who may see everything that runs, is told as before, and so is
   * the one whose job it is.
   */
  function refuseWhileBusy(who: Who): void {
    const busy = running();
    if (!busy) return;
    if (who.kind === "owner" || jobIsMine(busy, who)) throw new HttpError(409, `DevCrew is busy (${busy.kind} of ${busy.project}). Try again when it has finished.`);
    throw new HttpError(409, "Another job is running on this screen. Try again when it has finished.");
  }

  function start(
    who: Who,
    kind: Job["kind"],
    project: string,
    message: string,
    work: (job: Job) => Promise<void>,
    options: { tests?: boolean; request?: Job["request"]; carriedFrom?: string } = {},
  ): Job {
    refuseWhileBusy(who);
    const job: Job = {
      id: randomBytes(6).toString("hex"),
      kind,
      project,
      owner: ownerKey(who),
      state: "running",
      message,
      startedAt: new Date().toISOString(),
      ...(options.request ? { request: options.request } : {}),
      ...(options.carriedFrom ? { carriedFrom: options.carriedFrom } : {}),
    };
    jobs.set(job.id, job);
    void persist(job);
    // A job of one step starts it now; an implement run starts its steps as it announces them.
    const planned = plannedSteps(kind, { tests: options.tests });
    meters.set(job.id, { steps: [], planned, expected: new Map() });
    if (planned.length === 1) beginStep(job, planned[0]!);
    // An estimate that cannot be loaded leaves the bar without one: the job itself is not held up by it.
    loadExpected(job).catch(() => {});
    const endSteps = () => {
      const last = meters.get(job.id)?.steps.at(-1);
      if (last && !last.endedAt) last.endedAt = new Date().toISOString();
    };
    work(job).then(
      async () => {
        endSteps();
        job.state = "done";
        void persist(job);
        // Only a finished job teaches the estimates; a failed one stopped part-way.
        await recordStepTimes(db, kind, project, meters.get(job.id)?.steps ?? []).catch(() => {});
      },
      (error: unknown) => {
        endSteps();
        job.state = "failed";
        job.message = error instanceof Error ? error.message : String(error);
        if (error instanceof PlanReplyUnreadable) job.reply = error.reply;
        void persist(job);
      },
    );
    return job;
  }

  /** A job as the screen gets it: with how far it has got and how long it will likely take. */
  const jobView = (job: Job) => {
    const meter = meters.get(job.id);
    if (!meter) return job;
    const progress = progressOf(meter.steps, meter.planned, meter.expected, new Date(), job.state);
    return { ...job, progress: meter.count ? { ...progress, count: meter.count } : progress };
  };

  /** Where DevCrew keeps its copies of its pull requests' branches (item 4.3): only read here; fetching needs gitHubFor. */
  const branchCopies: PrBranchOptions = { ...(deps.prBranches?.dir ? { dir: deps.prBranches.dir } : {}), ...(deps.prBranches?.fetchUrl ? { fetchUrl: deps.prBranches.fetchUrl } : {}) };

  /**
   * Whose GitHub access a piece of GitHub work uses (decisions D18 and D19, G7): the owner's work DEVCREW_GITHUB_TOKEN;
   * a person's their own token, refreshed first when it ends within 5 minutes, and never DEVCREW_GITHUB_TOKEN, or they
   * could reach the owner's private repositories through it. The reader, open-pr's API and the branch fetch all come
   * from here, with that one token. The only place the screen reads the owner's token from the settings (src/boundaries.test.ts).
   */
  async function gitHubFor(who: Who): Promise<{ token: string | undefined; reader: GitHubReader; pullRequests: PullRequestApi; prBranches: PrBranchOptions }> {
    let token: string | undefined;
    if (who.kind === "owner") {
      token = config.github.token;
    } else {
      if (!keeper) throw new HttpError(403, "Sign in with GitHub is not set up on this screen.");
      try {
        token = await keeper.tokenFor(who.githubId);
      } catch (error) {
        if (error instanceof SignInAgainError) throw new HttpError(403, error.message);
        throw error;
      }
    }
    return {
      token,
      reader: deps.github ?? createGitHubReader({ apiUrl: config.github.apiUrl, ...(token ? { token } : {}) }),
      pullRequests: deps.pullRequests ?? gitHubPullRequests({ apiUrl: config.github.apiUrl, token }),
      prBranches: { ...branchCopies, ...(token ? { token } : {}) },
    };
  }


  /** For a scan: the indexer's "embedded 640/2270" lines, as a real count of the project read so far. */
  const countFrom = (job: Job, line: string) => {
    const m = /^embedded (\d+)\/(\d+)$/.exec(line);
    const meter = meters.get(job.id);
    if (m && meter) meter.count = { done: Number(m[1]), total: Number(m[2]), unit: "pieces" };
  };

  /**
   * The project's way (W4): every index job on this screen indexes, then has the rules reader read how the project
   * writes code, with the money of whoever's project it is (D19: a person's own limits, through money.callModelFor).
   * A reading that cannot run (no key, a cap, a person over their limit) is said in the job's last line and never
   * fails the job: the index is already stored by then.
   */
  async function indexAndRead(job: Job, who: Who, root: string, name: string): Promise<{ result: IndexResult; reading: string }> {
    const result = await indexRepo(db, await embed(), config, root, name, { log: (line) => ((job.message = line), countFrom(job, line)) });
    job.message = "Reading how the project writes code.";
    const outcome = await (deps.readConventions ?? readConventions)({ db, config, callModel: money.callModelFor(ownerKey(who)) }, name);
    // What now waits for the person, by group, so the job's page can say it and offer "Check them" (W9).
    const waiting = (await projectWay(db, name)).toCheck;
    const groups = new Map<string, number>();
    for (const r of waiting) groups.set(r.group, (groups.get(r.group) ?? 0) + 1);
    job.way = { toCheck: waiting.length, groups: [...groups] };
    return { result, reading: readingSentence(outcome) };
  }

  /**
   * Decision D14: after a scan, the test boxes of the suites it found (boxesAfterScan), only where this screen has test
   * boxes and the project may use them (D19, G-D3: the owner's, and trusted people's). Returns the job's last words.
   */
  async function boxesInBackground(name: string, root: string, result: IndexResult): Promise<string> {
    const commit = result.commit;
    if (!commit) return "";
    return boxesAfterScan(config.sandbox.boxes && (await mayUseTestBoxes(db, name)), result.tests.suites.length, () => {
      const build = deps.buildBoxes ?? buildBoxes;
      void build({ db, timeoutS: config.sandbox.buildTimeoutS }, { name, root, commit, suites: result.tests.suites }).catch((error: unknown) =>
        console.error(`test boxes for ${name} stopped: ${error instanceof Error ? error.message : String(error)}`),
      );
    });
  }

  /** Whether a project name is `who`'s (G5): another person's project, or a name they never had, is not. */
  async function isMine(who: Who, name: string): Promise<boolean> {
    return ownerOfProject(await projectOwners(db), name) === ownerKey(who);
  }

  /** One of `who`'s projects; another person's answers as if it did not exist (G5). */
  async function project(name: string, who: Who): Promise<{ name: string; root: string }> {
    const found = await db.query("SELECT name, root FROM repos WHERE name = $1", [name]);
    if (found.rowCount === 0 || !(await isMine(who, name))) throw new HttpError(404, `There is no project called "${name}".`);
    return found.rows[0];
  }

  /**
   * The repository to read at `base`: the project's folder, or DevCrew's copy when the base is a devcrew/* branch (item
   * 4.3), which was fetched before with the asker's own GitHub access (gitHubFor).
   */
  const readAt = (root: string, base: string, _who: Who): Promise<string> => repoForBase(root, base, branchCopies);

  /** A review of one of `who`'s projects; another person's answers as if it did not exist (G5). */
  async function reviewRow(id: string, who: Who): Promise<ReviewRow> {
    if (!/^\d{1,15}$/.test(id)) throw new HttpError(404, "There is no such review.");
    const found = await db.query(
      "SELECT id, repo, started_at, duration_ms, cost_usd, ok, detail FROM runs WHERE id = $1 AND kind = 'review'",
      [id],
    );
    if (found.rowCount === 0 || !(await isMine(who, String(found.rows[0].repo ?? "")))) throw new HttpError(404, "There is no such review.");
    return found.rows[0];
  }

  /** A proposal of one of `who`'s projects; another person's answers as if it did not exist (G5). */
  async function ownProposal(id: string, who: Who): Promise<ProposalView> {
    const view = await readProposal(proposalsDir, id);
    if (!(await isMine(who, view.project))) throw new ProposalNotFound(id);
    return view;
  }

  /** The proposals of `who`'s projects (G5). */
  async function ownProposals(who: Who): ReturnType<typeof listProposals> {
    const owners = await projectOwners(db);
    return (await listProposals(proposalsDir)).filter((p) => ownerOfProject(owners, p.project) === ownerKey(who));
  }

  /** One of `who`'s jobs; another person's answers as if it did not exist (G5). */
  async function ownJob(id: string, who: Who): Promise<Job> {
    await loaded;
    const job = jobs.get(id);
    if (!job || !jobIsMine(job, who)) throw new HttpError(404, "There is no such job.");
    return job;
  }

  /**
   * Claims a new project's name for `who` (G5): refused when the name is someone else's. The names in proposals and
   * jobs from before sign-in with GitHub are claimed for the owner first.
   */
  async function claim(name: string, who: Who): Promise<void> {
    await oldNamesClaimed;
    try {
      await claimProject(db, name, who);
    } catch (error) {
      if (error instanceof ProjectTaken) throw new HttpError(409, error.message);
      throw error;
    }
  }

  async function decisionsFor(ids: number[]): Promise<Map<number, Record<string, Choice>>> {
    const out = new Map<number, Record<string, Choice>>();
    if (ids.length === 0) return out;
    const found = await db.query("SELECT run_id, file, line, choice FROM review_decisions WHERE run_id = ANY($1)", [ids]);
    for (const row of found.rows) {
      const id = Number(row.run_id);
      const forRun = out.get(id) ?? {};
      forRun[key(row.file, row.line)] = row.choice;
      out.set(id, forRun);
    }
    return out;
  }

  /** The key a plan run's spec is marked done under, once its proposal is saved. */
  const savedKey = (jobId: string, spec: string) => `${checkpointKey(jobId, spec)}#saved`;

  /**
   * Runs the specs the person approved, two at a time under DEVCREW_MAX_USD_PER_PLAN; each writes its own proposal.
   * `from`: a cut-off plan run to carry on (2026-11-22).
   */
  async function startPlanRun(who: Who, body: Record<string, unknown>, from?: Job): Promise<Job> {
    const { name, root: projectRoot } = await project(text(body, "project"), who);
    const base = ref(body, "base");
    const root = await readAt(projectRoot, base, who);
    const baseCommit = await resolveCommit(root, base);
    if (!Array.isArray(body.specs) || body.specs.length === 0 || body.specs.length > MAX_PLAN_SPECS) {
      throw new HttpError(400, `Send between 1 and ${MAX_PLAN_SPECS} approved specs.`);
    }
    // Each must be approved (no draft line) and valid; all are checked before anything runs.
    const items = (body.specs as unknown[]).map((s, i) => {
      const named = (s ?? {}) as { name?: unknown; spec?: unknown; after?: unknown };
      const label = typeof named.name === "string" && /^spec-\d+$/.test(named.name) ? named.name : `spec-${i + 1}`;
      // The specs it builds on (decision D11): it runs after them, on their proposals.
      const after = Array.isArray(named.after) ? named.after.filter((a): a is string => typeof a === "string" && /^spec-\d+$/.test(a)) : [];
      return { name: label, spec: parseSpec(named.spec, `The ${label}`), ...(after.length > 0 ? { after } : {}) };
    });
    const testSuites = await getTestSuites(db, name);
    // Specs it builds on that are not in this run: their newest ready proposal of exactly the plan's spec is built on
    // instead of running them again (asked for by Abdulrahman, 2026-11-22), with the exact chain of proposals it was
    // itself built on, rebuilt on this base and checked file for file against what it was tested on (2026-11-23).
    const earlier = new Map<string, EarlierProposal>();
    const earlierMissing = new Map<string, string>();
    await loaded;
    const planFound = typeof body.plan === "string" && /^[0-9a-f]{12}$/.test(body.plan) ? jobs.get(body.plan) : undefined;
    // Only one's own plan is built on (G5).
    const planJob = planFound && jobIsMine(planFound, who) ? planFound : undefined;
    if (planJob?.kind === "plan" && planJob.plan) {
      const plan = planJob.plan;
      const inRun = new Set(items.map((item) => item.name));
      // Each spec of the plan as the person approved it now; undefined for one that is not an approved spec.
      const wanted = (spec: string): string | undefined => {
        const number = Number(spec.slice("spec-".length));
        const edited = plan.saved?.specs.find((s) => s.number === number)?.spec ?? plan.specs.find((s) => s.number === number)?.spec;
        try {
          return JSON.stringify(parseSpec(edited, `The ${spec}`));
        } catch {
          return undefined; // not an approved spec now: nothing sound to build on
        }
      };
      const deps_ = {
        sameSpec: (spec: string, text: string) => {
          const want = wanted(spec);
          try {
            return want !== undefined && JSON.stringify(parseSpec(JSON.parse(text), "The proposal's spec")) === want;
          } catch {
            return false;
          }
        },
        // The chain rebuilt on this base, in DevCrew's own copy, and compared with what the proposal was tested on.
        sameFiles: async (patches: readonly { name: string; patch: string }[], testedOn: string) => {
          const stacked = await stackProposals(root, baseCommit, patches, { dir: deps.stacksDir });
          return sameTree(stacked.repoRoot, stacked.commit, testedOn);
        },
      };
      for (const parent of new Set(items.flatMap((item) => item.after ?? []))) {
        if (inRun.has(parent)) continue;
        const found = await findReadyChain(proposalsDir, name, baseCommit, parent, deps_);
        if ("why" in found) {
          earlierMissing.set(parent, found.why);
          continue;
        }
        // Built on a spec this run makes again: its old proposal and the new one cannot both be stacked.
        const again = found.found.chain.find((l) => inRun.has(l.spec));
        if (again) {
          earlierMissing.set(parent, `its ready proposal was built on ${again.spec}'s older proposal, and ${again.spec} runs again in this run`);
          continue;
        }
        earlier.set(parent, found.found);
      }
    }
    // Carrying on a cut-off run (2026-11-22): a spec whose proposal it saved is done, and the specs built on it use that
    // proposal (when ready) like an earlier one; the others carry on from their saved steps.
    const done: NonNullable<Job["results"]> = [];
    if (from) {
      for (const item of items) {
        const kept = (await readCheckpoint(db, savedKey(from.id, item.name))) as { proposalId: string; status: string; headline: string; costUsd: number } | undefined;
        if (!kept) continue;
        done.push({ name: item.name, state: "done", status: kept.status, headline: kept.headline, proposalId: kept.proposalId, costUsd: kept.costUsd });
        if (kept.status === "ready") {
          earlier.set(item.name, { patch: (await readProposal(proposalsDir, kept.proposalId)).patch ?? "", proposalId: kept.proposalId, chain: await chainOf(proposalsDir, kept.proposalId) });
        }
      }
    }
    const left = items.filter((item) => !done.some((d) => d.name === item.name));
    const request = { route: "plans/run" as const, body };
    return start(who, "plan-run", name, left.length === 1 ? "Implementing 1 approved spec, two at a time." : `Implementing ${left.length} approved specs, two at a time.`, async (job) => {
      job.results = [...done];
      // Done specs stay done for a run that carries this one on.
      for (const d of done) await writeCheckpoint(db, savedKey(job.id, d.name), { proposalId: d.proposalId, status: d.status, headline: d.headline, costUsd: d.costUsd });
      if (left.length === 0) {
        job.message = "Every spec had already saved its proposal.";
        return;
      }
      const result = await runPlanSpecs(
        {
          db,
          config,
          callModel: money.callModelFor(ownerKey(who)),
          index: { repo: name, embed: await embed() },
          tests: testSuites.length > 0 ? { suites: testSuites, baseCache: baseRunCache(db), run: deps.sandboxRun ?? ((request) => runInSandbox({ ...request, limits: config.sandbox })) } : undefined,
          repoPath: root,
          base,
          // A spec that builds on others starts from their proposals, stacked in DevCrew's own copy (D11).
          stack: (patches) => stackProposals(root, baseCommit, patches, { dir: deps.stacksDir }),
          ...(earlier.size > 0 ? { earlier } : {}),
          earlierMissing,
          checkpointFor: (item) => checkpointStore(db, checkpointKey(job.id, item.name), from ? checkpointKey(from.id, item.name) : undefined),
          ...watching(job),
          log: (line) => watching(job).onActivity({ text: line, stage: true }),
          save: async (item, planned, outcome, builtOn) => {
            // Two runs can end in the same millisecond: the folder name is then taken, so try the next one.
            for (let ms = 0; ; ms++) {
              try {
                const files = proposalFiles(config, item.spec, planned, outcome);
                // Built on other specs' proposals: said in its result, so its page and its pull request know.
                if (item.after && item.after.length > 0) {
                  files["result.json"] = `${JSON.stringify({ ...JSON.parse(files["result.json"]!), stackedOn: item.after }, null, 2)}\n`;
                }
                // Its family tree: the exact proposals it was built on, bottom first (2026-11-23).
                if (builtOn.length > 0) files["built-on.json"] = builtOnFile(builtOn, planned.baseCommit, "recorded");
                const { id } = await saveProposal(proposalsDir, name, planned.baseCommit, files, new Date(Date.now() + ms));
                // Saved: a run that carries this one on treats the spec as done (2026-11-22).
                await writeCheckpoint(db, savedKey(job.id, item.name), { proposalId: id, status: outcome.status, headline: outcome.headline, costUsd: outcome.costUsd });
                return id;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST" || ms >= 5) throw error;
              }
            }
          },
        },
        left,
      );
      job.results = [...done, ...result.items.map((r) =>
        r.state === "done"
          ? { name: r.name, state: r.state, status: r.outcome.status, headline: r.outcome.headline, proposalId: r.folder, costUsd: r.outcome.costUsd }
          : r.state === "error"
            ? { name: r.name, state: r.state, headline: r.error, costUsd: r.costUsd }
            : { name: r.name, state: r.state, headline: r.reason, costUsd: 0 },
      )];
      job.spentUsd = result.spentUsd;
      job.totalUsd = result.totalUsd;
      const ready = result.items.filter((r) => r.state === "done" && r.outcome.status === "ready").length + done.filter((d) => d.status === "ready").length;
      job.message = `${ready} of ${items.length} ready, $${result.spentUsd.toFixed(2)} of $${result.totalUsd.toFixed(2)} spent.`;
    }, { request, ...(from ? { carriedFrom: from.id } : {}) });
  }

  /** Runs the implementer on the approved spec; the proposal is written to proposals/, never applied. `from` as above. */
  async function startImplement(who: Who, body: Record<string, unknown>, from?: Job): Promise<Job> {
    const { spec, name, planned } = await implementPlan(who, body);
    const testSuites = await getTestSuites(db, name);
    return start(who, "implement", name, "The implementer is writing the change; then the checks and the reviewers run.", async (job) => {
      const outcome = await runImplement(
        {
          db,
          config,
          callModel: money.callModelFor(ownerKey(who)),
          index: { repo: name, embed: await embed() },
          tests: testSuites.length > 0 ? { suites: testSuites, baseCache: baseRunCache(db), run: deps.sandboxRun ?? ((request) => runInSandbox({ ...request, limits: config.sandbox })) } : undefined,
          ...watching(job),
          // Its steps, saved under this job; read from the cut-off job's when carrying on (2026-11-22).
          checkpoint: checkpointStore(db, checkpointKey(job.id), from ? checkpointKey(from.id) : undefined),
        },
        spec,
        planned,
      );
      const { id } = await saveProposal(proposalsDir, name, planned.baseCommit, proposalFiles(config, spec, planned, outcome));
      job.proposalId = id;
      job.message = outcome.headline;
    }, { tests: testSuites.length > 0, request: { route: "implement", body }, ...(from ? { carriedFrom: from.id } : {}) });
  }

  /** The plan a plan run ran specs of, when it was started from that plan's page and the plan is still kept. */
  const planOfRun = (run: Job): string | undefined => {
    const id = run.kind === "plan-run" ? run.request?.body.plan : undefined;
    return typeof id === "string" && jobs.get(id)?.kind === "plan" ? id : undefined;
  };

  /**
   * What has run of one plan (2026-12-02: after running one spec there was no way back to approve the next): by spec
   * name, the newest result among the person's own plan runs started from that plan's page.
   */
  function ranOfPlan(planId: string, who: Who): Record<string, { state: string; status?: string; proposalId?: string; run: string; at: string }> {
    const ran: Record<string, { state: string; status?: string; proposalId?: string; run: string; at: string }> = {};
    const runs = [...jobs.values()].filter((j) => j.kind === "plan-run" && jobIsMine(j, who) && planOfRun(j) === planId);
    for (const run of runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
      for (const r of run.results ?? []) {
        ran[r.name] = { state: r.state, ...(r.status ? { status: r.status } : {}), ...(r.proposalId ? { proposalId: r.proposalId } : {}), run: run.id, at: run.startedAt };
      }
    }
    return ran;
  }

  /** The plan a proposal's spec came from, when a plan run of the person's made it from a plan still kept. */
  function planOfProposal(id: string, who: Who): string | undefined {
    for (const job of jobs.values()) {
      if (job.kind === "plan-run" && jobIsMine(job, who) && job.results?.some((r) => r.proposalId === id)) {
        const plan = planOfRun(job);
        if (plan) return plan;
      }
    }
    return undefined;
  }

  /**
   * Where a proposal's saved steps are kept (src/checkpoint.ts): under the implement or fix run that made it, or under
   * its spec's name in the plan run that did. Several when a plan run was carried on: the run that carried it on lists
   * the proposal too, but its steps are under the run that made it.
   */
  async function stepsKeysOf(id: string): Promise<string[]> {
    await loaded;
    const keys: string[] = [];
    for (const job of jobs.values()) {
      if (job.kind === "implement" && job.proposalId === id) keys.push(checkpointKey(job.id));
      const item = job.kind === "plan-run" ? job.results?.find((r) => r.proposalId === id) : undefined;
      if (item) keys.push(checkpointKey(job.id, item.name));
    }
    return keys;
  }

  /**
   * Whether "Fix it" can run on a proposal (2026-11-23): only a not-ready one, not yet a pull request, whose run's
   * saved steps are still kept for exactly its spec and base. Otherwise why not, in plain words for the page.
   */
  async function fixOffer(view: ProposalView): Promise<{ can: true; key: string; spec: Spec; round: number } | { can: false; why: string }> {
    if (view.status === "ready") return { can: false, why: "It is ready." };
    if (view.status !== "not ready") return { can: false, why: "It did not finish, so there is no change to fix. Run its spec again." };
    if (view.pullRequest) return { can: false, why: "It is already a pull request." };
    let key: string | undefined;
    let info: Awaited<ReturnType<typeof checkpointInfo>>;
    for (const k of await stepsKeysOf(view.id)) {
      info = await checkpointInfo(db, k);
      if (info) {
        key = k;
        break;
      }
    }
    if (!key || !info || info.stage !== "tested" || info.baseCommit !== view.baseCommit) {
      return { can: false, why: "Its saved work is not kept any more (DevCrew keeps a run's steps for 30 days), so its spec would have to run again from the start." };
    }
    try {
      const spec = parseSpec(JSON.parse(info.spec), "The saved spec");
      // The run carries on only for exactly the spec its steps were saved for.
      if (JSON.stringify(spec) !== info.spec) throw new SpecError("The saved spec", ["it is not the spec as saved"]);
      return { can: true, key, spec, round: info.round };
    } catch {
      return { can: false, why: "Its saved spec can no longer be read, so its spec would have to run again from the start." };
    }
  }

  /**
   * Fixes a not-ready proposal (2026-11-23): its run carries on from its saved steps, with EXTRA_ROUNDS more fix rounds
   * and the person's note, under the usual caps; the result is a new proposal that says which one it fixes. `from` as
   * above, for a fix run that was cut off.
   */
  async function startFix(who: Who, body: Record<string, unknown>, from?: Job): Promise<Job> {
    const id = text(body, "proposal");
    if (body.note !== undefined && typeof body.note !== "string") throw new HttpError(400, "The note must be text.");
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length > FIX_NOTE_CHARS) throw new HttpError(400, `Keep the note under ${FIX_NOTE_CHARS} characters.`);
    const view = await ownProposal(id, who);
    const offer = await fixOffer(view);
    if (!offer.can) throw new HttpError(409, `This proposal cannot be fixed: ${offer.why}`);
    // Set when the fix first starts, so a cut-off fix carried on stops where the first meant to.
    const lastRound = typeof body.lastRound === "number" && Number.isInteger(body.lastRound) ? body.lastRound : offer.round + EXTRA_ROUNDS;
    // Planned on exactly what it was built on: the same copy and commit (for a stacked one, DevCrew's stack copy).
    const planned = await planImplement({ db, config, searchAvailable: true, project: view.project }, view.repoRoot, view.baseCommit, offer.spec);
    const testSuites = await getTestSuites(db, view.project);
    const more = lastRound - offer.round;
    // A cut-off fix run carries on from its own steps when it saved any; else it starts from the finished run's.
    const fresh = !from || (await checkpointInfo(db, checkpointKey(from.id))) === undefined;
    return start(who, "implement", view.project, more === 1 ? `Fixing ${view.title || "the proposal"} from its saved work: up to 1 more round.` : `Fixing ${view.title || "the proposal"} from its saved work: up to ${more} more rounds.`, async (job) => {
      job.fixes = id;
      const outcome = await runImplement(
        {
          db,
          config,
          callModel: money.callModelFor(ownerKey(who)),
          index: { repo: view.project, embed: await embed() },
          tests: testSuites.length > 0 ? { suites: testSuites, baseCache: baseRunCache(db), run: deps.sandboxRun ?? ((request) => runInSandbox({ ...request, limits: config.sandbox })) } : undefined,
          ...watching(job),
          // Its own steps; read from a cut-off fix run's when carrying on, else from the run that made the proposal.
          checkpoint: checkpointStore(db, checkpointKey(job.id), [...(from ? [checkpointKey(from.id)] : []), offer.key]),
          fix: { lastRound, fresh, ...(note ? { note } : {}) },
        },
        offer.spec,
        planned,
      );
      const files = proposalFiles(config, offer.spec, planned, outcome);
      // Built on what the proposal it fixes was built on, and says which one it fixes.
      files["result.json"] = `${JSON.stringify({ ...JSON.parse(files["result.json"]!), ...(view.stackedOn.length > 0 ? { stackedOn: view.stackedOn } : {}), fixes: id }, null, 2)}\n`;
      if (view.builtOn && view.builtOn.length > 0) files["built-on.json"] = builtOnFile(view.builtOn, planned.baseCommit, "recorded");
      const saved = await saveProposal(proposalsDir, view.project, planned.baseCommit, files);
      job.proposalId = saved.id;
      job.message = outcome.headline;
    }, { tests: testSuites.length > 0, request: { route: "fix", body: { proposal: id, note, lastRound } }, ...(from ? { carriedFrom: from.id } : {}) });
  }

  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/api\/status$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => ({
        // The screen's month for the owner; a person's own month for a person (G6).
        ...(who.kind === "owner"
          ? { spentUsd: await spentThisMonth(db), capUsd: config.budget.maxUsdPerMonth }
          : await money.monthOf(ownerKey(who))),
        reviewCapUsd: config.budget.maxUsdPerReview,
        auth: config.auth.mode,
        model: config.model,
        // The header's crew (G8): one's own running job; whether any job runs, so a person can be told to wait; and for
        // the owner, who may see everything that runs, someone else's running job by kind and project, without its page.
        ...((busy) => ({
          job: busy && jobIsMine(busy, who) ? busy : null,
          busy: busy !== undefined,
          ...(who.kind === "owner" && busy && !jobIsMine(busy, who) ? { othersJob: { kind: busy.kind, project: busy.project, startedAt: busy.startedAt } } : {}),
        }))(running()),
        // The online screen (behind a public address) uploads folders; the one on this computer reads them in place.
        online: config.web.publicUrl !== undefined,
        // Whether this screen builds and runs test boxes (DEVCREW_TEST_BOXES); they need Docker.
        testBoxes: config.sandbox.boxes,
        pickFolder: pickFolderHere(),
        // The server's folders: the owner's to pick from.
        projectsRoot: who.kind === "owner" ? config.projects.root : null,
        reposDir: who.kind === "owner" ? config.projects.reposDir : null,
        uploadMaxBytes: UPLOAD_MAX_BYTES,
        uploadFileMaxBytes: UPLOAD_FILE_MAX_BYTES,
      }),
    },
    {
      method: "GET",
      pattern: /^\/api\/settings$/,
      whose: "owner-only",
      run: async (_match, _request, _url, who) => ({ settings: adjustableSettings(envFile, undefined, await loadOverrides(db)), spentUsd: await spentThisMonth(db) }),
    },
    {
      // This month's spending per kind and per day, from the run log, for every project or one (History's charts).
      method: "GET",
      pattern: /^\/api\/spend$/,
      whose: "theirs",
      run: async (_match, _request, url, who) => {
        // A person: their own month and their cap, and when it starts again (G6).
        if (who.kind === "person") return { person: true, ...(await money.monthOf(ownerKey(who))), startsAgain: startsAgain(new Date()) };
        const project = url.searchParams.get("project") || undefined;
        if (project !== undefined && !/^[\w.-]{1,100}$/.test(project)) throw new HttpError(400, "That is not a project name.");
        // Each person's part of the month (D19): theirs and the owner's add up to the month's total.
        const people = await spendByPerson(db);
        const month = await spendThisMonth(db, project);
        return {
          ...month,
          project: project ?? null,
          capUsd: config.budget.maxUsdPerMonth,
          ...(project === undefined
            ? {
                people: people.map((p) => ({ login: p.login, usd: p.usd })),
                // The owner's own part: the month's total less the people's, so the parts add up to it.
                ownerUsd: Math.max(0, month.totalUsd - people.reduce((sum, p) => sum + p.usd, 0)),
                peopleShareUsd: config.budget.maxUsdPerMonth * PEOPLE_SHARE,
              }
            : {}),
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/settings$/,
      whose: "owner-only",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        if (running()) throw new HttpError(409, "Wait until the current job has finished before changing limits.");
        const changes = body.changes;
        if (typeof changes !== "object" || changes === null || Array.isArray(changes)) {
          throw new HttpError(400, "Nothing to change.");
        }
        // Kept in the database, on top of .env and the environment (Coolify's settings included): checked whole first,
        // so a limit is either changed with the rest still valid or not changed at all (2026-12-02).
        let next: Record<string, string>;
        try {
          next = changedOverrides(envFile, await loadOverrides(db), changes as Record<string, unknown>);
        } catch (error) {
          // Only what is wrong: the .env advice of a ConfigError does not fit a change made on this page.
          if (error instanceof ConfigError) throw new HttpError(400, `Not saved: ${error.problems.join("; ")}.`);
          throw error;
        }
        await saveOverrides(db, next, ownerKey(who));
        config = reloadConfig(envFile, next);
        return { settings: adjustableSettings(envFile, undefined, next), spentUsd: await spentThisMonth(db) };
      },
    },
    {
      // Which keys and tokens are set, and where from: never a value, only a secret's last four characters.
      method: "GET",
      pattern: /^\/api\/keys$/,
      whose: "owner-only",
      run: async (_match, _request, _url, who) => keySettings(envFile),
    },
    {
      // Sets or removes one key in .env, only from this page. Write-only: the answer never holds the value.
      method: "POST",
      pattern: /^\/api\/keys$/,
      whose: "owner-only",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        if (running()) throw new HttpError(409, "Wait until the current job has finished before changing keys.");
        const keys = updateKey(envFile, body.key, body.value);
        // The limits changed on this page stay on top of the new keys.
        config = reloadConfig(envFile, await loadOverrides(db));
        return keys;
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/jobs\/([0-9a-f]{12})$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const job = await ownJob(match[1]!, who);
        // A plan: what has run of it, so its page shows which spec is next; a plan run: its plan, for the way back.
        if (job.kind === "plan" && job.plan) return { ...jobView(job), ran: ranOfPlan(job.id, who) };
        const fromPlan = job.kind === "plan-run" ? planOfRun(job) : undefined;
        return fromPlan ? { ...jobView(job), fromPlan } : jobView(job);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => {
        const owners = await projectOwners(db);
        const all = await db.query(
          `SELECT r.name, r.root, r.commit_sha, r.file_count, r.indexed_at, r.test_image, r.test_command, r.detected_tests,
                  (SELECT count(*) FROM runs WHERE kind = 'review' AND repo = r.name) AS reviews
             FROM repos r ORDER BY r.name`,
        );
        // Only one's own projects (G5).
        const found = { rows: all.rows.filter((row: { name: string }) => ownerOfProject(owners, row.name) === ownerKey(who)) };
        // Each suite's test box (decision D14), by project and suite key.
        const boxRows = await db.query("SELECT repo, suite, image, state, detail, duration_ms, updated_at, commit_sha, recipe_hash FROM test_boxes");
        // What a box build usually takes, from the builds in the run log (reused boxes, which take no time, left out):
        // the same suite before, else the same kind of suite (dotnet, node, flutter, python) on any project.
        const built = await db.query(
          "SELECT repo, detail->>'suite' AS suite, duration_ms FROM runs WHERE kind = 'box-build' AND ok AND detail->>'built' = 'true' ORDER BY id DESC LIMIT 200",
        );
        const buildHistory = (built.rows as { repo: string; suite: string; duration_ms: number }[]).map((r) => ({
          repo: `${r.repo}\n${r.suite}`,
          step: String(r.suite).split("-")[0]!,
          ms: Number(r.duration_ms),
        }));
        const boxExpected = (repo: string, suite: string): number | undefined => {
          const same = buildHistory.filter((h) => h.repo === `${repo}\n${suite}`).map((h) => h.ms);
          return same.length > 0 ? median(same) : estimates(buildHistory, "").get(suite.split("-")[0]!);
        };
        const boxes = new Map<string, Record<string, unknown>>(
          boxRows.rows.map((b) => [
            `${b.repo}\n${b.suite}`,
            {
              state: b.state,
              image: b.image,
              // The end of a failed build's log: target text, shown as text only.
              detail: b.state === "failed" && b.detail ? String(b.detail).slice(-4000) : null,
              // A build still marked as building long after the time limit was cut off (DevCrew stopped while it ran).
              interrupted: b.state === "building" && Date.now() - new Date(b.updated_at).getTime() > (config.sandbox.buildTimeoutS + 60) * 1000,
              durationMs: b.duration_ms,
              updatedAt: new Date(b.updated_at).toISOString(),
              commit: b.commit_sha as string | null,
              recipeHash: b.recipe_hash as string | null,
              // For a box being built or waiting its turn: what its build usually takes, when DevCrew has built one like it.
              expectedMs: b.state === "building" ? (boxExpected(b.repo, b.suite) ?? null) : null,
            },
          ]),
        );
        /** Whether a ready box was built from DevCrew's recipe as it is now; one git call per project with boxes. */
        const outdatedBoxes = async (name: string, root: string, suites: FoundSuite[]): Promise<Set<string>> => {
          const mine = suites.map((s) => [suiteKey(s), boxes.get(`${name}\n${suiteKey(s)}`)] as const).filter(([, b]) => b?.state === "ready");
          const commit = mine.find(([, b]) => b?.commit)?.[1]?.commit;
          if (mine.length === 0 || typeof commit !== "string") return new Set();
          try {
            const now = await currentRecipes(name, root, commit, suites);
            return new Set(mine.filter(([key, b]) => b?.recipeHash !== now.get(key)?.hash).map(([key]) => key));
          } catch {
            // Not checked (the folder or commit cannot be read): shown as out of date, never as ready.
            return new Set(mine.map(([key]) => key));
          }
        };
        return Promise.all(
          found.rows.map(async (row) => {
            // Up to date means: the commit that was read is still the one checked out.
            let head: string | undefined;
            try {
              head = (await gitRead(row.root, ["rev-parse", "HEAD"])).trim();
            } catch {
              head = undefined;
            }
            const suites = (row.detected_tests?.suites ?? []) as FoundSuite[];
            const outdated = head === undefined ? new Set<string>() : await outdatedBoxes(row.name, row.root, suites);
            // Which branch the folder is on now, and the branch the commit that was read sits on (the Ask page says
            // what it answers from). Read-only git; null when git cannot tell (a detached HEAD, a commit on no branch).
            const quiet = (args: string[]) => gitRead(row.root, args).then((s) => s.trim(), () => "");
            const branchNow = head === undefined ? "" : await quiet(["rev-parse", "--abbrev-ref", "HEAD"]);
            const readOn = row.commit_sha ? (await quiet(["name-rev", "--name-only", "--refs=refs/heads/*", row.commit_sha])).replace(/\^0$/, "") : "";
            return {
              name: row.name,
              root: row.root,
              commit: row.commit_sha ? String(row.commit_sha).slice(0, 7) : null,
              readBranch: readOn && readOn !== "undefined" ? readOn : null,
              branch: branchNow && branchNow !== "HEAD" ? branchNow : null,
              headCommit: head ? head.slice(0, 7) : null,
              // One of the screen's own copies (from GitHub or an upload): removing the project removes it too.
              copy: isCopy(config.projects.reposDir, row.root),
              files: row.file_count,
              refreshedAt: new Date(row.indexed_at).toISOString(),
              reviews: Number(row.reviews),
              tests: row.test_image && row.test_command ? { image: row.test_image, command: row.test_command } : null,
              // The suites found on the last scan, each with its plain-words line; null when not looked for yet.
              found: row.detected_tests
                ? {
                    suites: suites.map((suite) => {
                      const box = boxes.get(`${row.name}\n${suiteKey(suite)}`);
                      return {
                        ...suite,
                        text: describeSuite(suite),
                        box: box ? { ...box, outdated: outdated.has(suiteKey(suite)) } : null,
                        // What building this suite's box usually takes, for the progress of boxes still to build.
                        buildMs: boxExpected(row.name, suiteKey(suite)) ?? null,
                      };
                    }),
                    notes: row.detected_tests.notes as string[],
                  }
                : null,
              boxesBuilding: isBuilding(row.name),
              // The project's way (W9): suggestions waiting for the person.
              rulesToCheck: (await projectWay(db, row.name)).toCheck.length,
              state: head === undefined ? "missing" : head === row.commit_sha ? "current" : "stale",
            };
          }),
        );
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects$/,
      whose: "owner-only",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const root = path.resolve(text(body, "path"));
        const name = (typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : path.basename(root)).toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
          throw new HttpError(400, "A project name can only have letters, digits, dots, dashes and underscores.");
        }
        try {
          await gitRead(root, ["rev-parse", "--git-dir"]);
        } catch {
          throw new HttpError(400, `${root} is not a git repository on this computer.`);
        }
        await claim(name, who);
        return start(who, "refresh", name, "Reading the project for the first time. This can take several minutes.", async (job) => {
          const { result, reading } = await indexAndRead(job, who, root, name);
          job.message = `The project is ready.${await boxesInBackground(name, root, result)}${reading}`;
        });
      },
    },
    {
      // A question about one project's code, answered by the Librarian (src/ask.ts): read-only, from the project's
      // index, every claim cited by file and line. One model call under the per-run and monthly caps; when retrieval
      // finds nothing that matches, "I don't know" with no model call. Logged as a run of kind "ask".
      method: "POST",
      pattern: /^\/api\/ask$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const project = text(body, "project");
        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (question === "") throw new HttpError(400, "Write a question first.");
        if (question.length > ASK_QUESTION_MAX) throw new HttpError(400, `A question can be at most ${ASK_QUESTION_MAX} characters.`);
        const known = await db.query("SELECT name FROM repos WHERE name = $1", [project]);
        if (known.rowCount === 0 || !(await isMine(who, project))) throw new HttpError(404, `There is no project called "${project}". Add it on Projects first.`);
        const lang = body.lang === "ar" ? "ar" : "en";
        const result = await (deps.ask ?? ask)({ db, embed: await embed(), config, callModel: money.callModelFor(ownerKey(who)) }, project, question);
        const view = askAnswerView(result);
        if (result.outcome !== "answered") return view;
        // The same answer in plain words, in the screen's language (2026-11-30), for someone who does not read code.
        // When it cannot be made, the page says why and shows the answer as it is.
        try {
          const plain = await (deps.plain ?? plainAnswer)({ db, config, callModel: money.callModelFor(ownerKey(who)) }, { repo: project, question, answer: result.answer, lang });
          return { ...view, plainCostUsd: plain.costUsd, ...(plain.ok ? { plain: plain.plain } : { plainWhy: plain.why }) };
        } catch (error) {
          if (error instanceof BudgetError || error instanceof ModelError) return { ...view, plainWhy: error.message };
          throw error;
        }
      },
    },
    {
      // A project's last ten questions on the Ask page, from the run log, and the most one question may cost.
      method: "GET",
      pattern: /^\/api\/ask$/,
      whose: "theirs",
      run: async (_match, _request, url, who) => {
        const project = url.searchParams.get("project") ?? "";
        if (!/^[\w.-]{1,100}$/.test(project)) throw new HttpError(400, "That is not a project name.");
        if (!(await isMine(who, project))) throw new HttpError(404, `There is no project called "${project}".`);
        // Each question with its plain version, when one was made: the first that passed after it, for the same question.
        const found = await db.query(
          `SELECT a.started_at, a.cost_usd, a.detail->>'question' AS question, a.detail->>'outcome' AS outcome, a.detail->>'answer' AS answer,
                  p.detail->'plain' AS plain, p.cost_usd AS plain_cost
             FROM runs a
             LEFT JOIN LATERAL (
               SELECT q.detail, q.cost_usd FROM runs q
                WHERE q.kind = 'ask-plain' AND q.repo = a.repo AND q.ok AND q.id > a.id AND q.detail->>'question' = a.detail->>'question'
                ORDER BY q.id LIMIT 1) p ON true
            WHERE a.kind = 'ask' AND a.repo = $1 ORDER BY a.id DESC LIMIT 10`,
          [project],
        );
        type Row = { started_at: Date; cost_usd: string; question: string | null; outcome: string | null; answer: string | null; plain: PlainAnswer | null; plain_cost: string | null };
        return {
          capUsd: config.budget.maxUsdPerRun,
          recent: (found.rows as Row[]).map((r) => ({
            at: new Date(r.started_at).toISOString(),
            costUsd: Number(r.cost_usd) + Number(r.plain_cost ?? 0),
            question: r.question ?? "",
            outcome: r.outcome ?? "",
            answer: r.answer ?? "",
            ...(r.plain ? { plain: r.plain } : {}),
          })),
        };
      },
    },
    {
      // The project's way (W6): the suggestions to check, and the approved and rejected rules, of one of `who`'s
      // projects; another person's answers 404 (D19).
      method: "GET",
      pattern: /^\/api\/projects\/([^/]+)\/way$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const { name, root } = await project(decodeURIComponent(match[1]!), who);
        return withLines(root, await projectWay(db, name));
      },
    },
    {
      // Approve or reject one rule: a suggestion waiting, or one already decided (a person may change their mind).
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/way\/decide$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const { name, root } = await project(decodeURIComponent(match[1]!), who);
        const body = await readJson(request);
        const key = text(body, "key");
        const decision = body.decision;
        if (decision !== "approved" && decision !== "rejected") throw new HttpError(400, 'A decision is "approved" or "rejected".');
        try {
          return await withLines(root, await decide(db, name, key, decision, ownerKey(who)));
        } catch (error) {
          if (error instanceof UnknownRule) throw new HttpError(404, "That rule is no longer suggested here. Reload the page.");
          throw error;
        }
      },
    },
    {
      // "Approve all in this group": every suggestion of one group still waiting.
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/way\/approve-group$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const { name, root } = await project(decodeURIComponent(match[1]!), who);
        const group = text(await readJson(request), "group");
        if (!(GROUP_ORDER as readonly string[]).includes(group)) throw new HttpError(400, "There is no such group of rules.");
        return withLines(root, await approveGroup(db, name, group as WayGroup, ownerKey(who)));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/refresh$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const { name, root } = await project(decodeURIComponent(match[1]!), who);
        const gh = isCopy(config.projects.reposDir, root) ? await gitHubFor(who) : undefined;
        return start(who, "refresh", name, "Looking for files that changed.", async (job) => {
          // A copy made from GitHub first takes in its branch's new commits (with the GitHub token); a folder read in place
          // and an uploaded copy are read as they are.
          if (isCopy(config.projects.reposDir, root)) {
            job.message = "Bringing in new commits from GitHub.";
            await (deps.updateCopy ?? updateCopy)({ reposDir: config.projects.reposDir, root, token: gh?.token });
          }
          const { result, reading } = await indexAndRead(job, who, root, name);
          job.message = `Up to date: ${result.filesIndexed} files re-read, ${result.filesUnchanged} unchanged.${await boxesInBackground(name, root, result)}${reading}`;
        });
      },
    },
    {
      // Where a project can come from (2026-11-29): on this computer, the folders inside the projects folder.
      method: "GET",
      pattern: /^\/api\/projects\/folders$/,
      whose: "owner-only",
      run: async (_match, _request, url, who) => listFolders(config.projects.root, url.searchParams.get("dir") || config.projects.root),
    },
    {
      // Windows' own folder window, on the computer the screen runs on; never on the online screen.
      method: "POST",
      pattern: /^\/api\/projects\/pick-folder$/,
      whose: "owner-only",
      run: async (_match, _request, _url, who) => {
        if (!pickFolderHere()) throw new HttpError(409, "Picking a folder needs the screen running on your own Windows computer. Online, upload the folder instead.");
        return { path: await (deps.pickFolder ?? pickFolderOnWindows)(config.projects.root) };
      },
    },
    {
      // The repositories the GitHub token can see.
      method: "GET",
      pattern: /^\/api\/projects\/github$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => {
        try {
          const { reader } = await gitHubFor(who);
          if (who.kind === "owner") return { repositories: await reader.repositories() };
          // A person sees what they gave the App; with none installed, where to install it and pick repositories (G7).
          const installed = await reader.installedRepositories();
          return {
            repositories: installed.repositories,
            ...(installed.installations === 0 && githubApp ? { install: `https://github.com/apps/${githubApp.slug}/installations/new` } : {}),
          };
        } catch (error) {
          if (error instanceof GitHubError) throw new HttpError(400, error.message);
          throw error;
        }
      },
    },
    {
      // Copies a GitHub repository into DevCrew's own repos folder, then reads it like any project.
      method: "POST",
      pattern: /^\/api\/projects\/github$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const { owner, repo } = parseGitHubRepo(text(body, "repository"));
        const gh = await gitHubFor(who);
        if (who.kind === "person") {
          // A person's limits (decision G-D5): a few projects, none too big, so the server's disk is not filled.
          const owners = await projectOwners(db);
          const theirs = (await db.query("SELECT name FROM repos")).rows.filter((row: { name: string }) => ownerOfProject(owners, row.name) === ownerKey(who));
          if (theirs.length >= config.limits.person.maxProjects) throw new HttpError(409, `You have ${theirs.length} projects; one person can have at most ${config.limits.person.maxProjects} here. Remove one first.`);
          let sizeKb: number;
          try {
            sizeKb = await gh.reader.repositorySizeKb(owner, repo);
          } catch (error) {
            if (error instanceof GitHubError) throw new HttpError(400, error.message);
            throw error;
          }
          if (sizeKb > config.limits.person.maxRepoMb * 1024) throw new HttpError(409, `${owner}/${repo} is ${Math.round(sizeKb / 1024)} MB on GitHub; a person can copy up to ${config.limits.person.maxRepoMb} MB here.`);
        }
        const name = (typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : repo).toLowerCase();
        if (!PROJECT_NAME.test(name)) throw new HttpError(400, "A project name can only have letters, digits, dots, dashes and underscores.");
        if ((await db.query("SELECT name FROM repos WHERE name = $1", [name])).rowCount) throw new HttpError(409, `There is already a project called "${name}".`);
        const branch = typeof body.branch === "string" && body.branch.trim() !== "" ? body.branch.trim() : undefined;
        await claim(name, who);
        return start(who, "refresh", name, `Copying ${owner}/${repo} from GitHub.`, async (job) => {
          const root = await (deps.copyFromGitHub ?? copyFromGitHub)({ reposDir: config.projects.reposDir, owner, repo, name, ...(branch ? { branch } : {}), token: gh.token });
          job.message = "Reading the project for the first time. This can take several minutes.";
          const { result, reading } = await indexAndRead(job, who, root, name);
          job.message = `The project is ready.${await boxesInBackground(name, root, result)}${reading}`;
        });
      },
    },
    {
      // The online screen's upload (2026-11-29): a new upload, then its files in batches, then "done".
      method: "POST",
      pattern: /^\/api\/uploads$/,
      whose: "owner-only",
      run: async (_match, _request, _url, who) => ({ id: await startUpload(config.projects.reposDir), maxBytes: UPLOAD_MAX_BYTES, maxFiles: UPLOAD_MAX_FILES, fileMaxBytes: UPLOAD_FILE_MAX_BYTES }),
    },
    {
      method: "POST",
      pattern: /^\/api\/uploads\/([0-9a-f]{16})$/,
      whose: "owner-only",
      run: async (match, request, _url, who) => {
        const body = await readJson(request, UPLOAD_BATCH_BYTES);
        if (!Array.isArray(body.files)) throw new HttpError(400, "No files were sent.");
        const files = body.files.map((f) => ({ path: String((f as { path?: unknown })?.path ?? ""), data: String((f as { data?: unknown })?.data ?? "") }));
        return addUploadFiles(config.projects.reposDir, match[1]!, files);
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/uploads\/([0-9a-f]{16})\/done$/,
      whose: "owner-only",
      run: async (match, request, _url, who) => {
        const body = await readJson(request);
        const name = text(body, "name").toLowerCase();
        if (!PROJECT_NAME.test(name)) throw new HttpError(400, "A project name can only have letters, digits, dots, dashes and underscores.");
        const known = await db.query("SELECT root FROM repos WHERE name = $1", [name]);
        const knownRoot = known.rows[0]?.root as string | undefined;
        if (knownRoot !== undefined && path.resolve(knownRoot) !== path.resolve(config.projects.reposDir, name)) {
          throw new HttpError(409, `There is already a project called "${name}" that was not uploaded. Pick another name.`);
        }
        await claim(name, who);
        return start(who, "refresh", name, "Saving the uploaded folder.", async (job) => {
          const root = await finishUpload(config.projects.reposDir, match[1]!, name);
          job.message = "Reading the project. This can take several minutes.";
          const { result, reading } = await indexAndRead(job, who, root, name);
          job.message = `The project is ready.${await boxesInBackground(name, root, result)}${reading}`;
        });
      },
    },
    {
      // Removes a project (2026-11-29): its index and test boxes (the database removes them with it) and, when it is
      // one of DevCrew's own copies, that copy. A folder read in place, the run log and proposals stay.
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/remove$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const body = await readJson(request);
        const { name, root } = await project(decodeURIComponent(match[1]!), who);
        if (body.confirm !== name) throw new HttpError(400, `Type ${name} to remove it.`);
        refuseWhileBusy(who);
        await db.query("DELETE FROM repos WHERE name = $1", [name]);
        const copy = isCopy(config.projects.reposDir, root);
        if (copy) await removeCopy(config.projects.reposDir, root);
        return { removed: name, folderRemoved: copy };
      },
    },
    {
      // The project's test setup for the sandbox, set by the person; never read from the repository.
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/tests$/,
      whose: "owner-only",
      run: async (match, request, _url, who) => {
        const { name } = await project(decodeURIComponent(match[1]!), who);
        const body = await readJson(request);
        if (body.clear === true) {
          await setProjectTests(db, name, null);
          return { tests: null };
        }
        const setup = { image: text(body, "image"), command: parseTestCommand(text(body, "command")) };
        await setProjectTests(db, name, setup);
        return { tests: setup };
      },
    },
    {
      // The project's open GitHub issues with a label, each as ticket text for a draft spec. Reads GitHub; writes nothing.
      method: "GET",
      pattern: /^\/api\/projects\/([^/]+)\/issues$/,
      whose: "theirs",
      run: async (match, _request, url, who) => {
        const { root } = await project(decodeURIComponent(match[1]!), who);
        const label = url.searchParams.get("label") ?? "devcrew";
        try {
          checkLabel(label);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        let repo;
        try {
          repo = await projectRepository(root);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        const github = (await gitHubFor(who)).reader;
        try {
          return { repository: `${repo.owner}/${repo.repo}`, label, issues: await issuesForIntake(github, repo, label) };
        } catch (error) {
          if (error instanceof GitHubError) throw new HttpError(502, error.message);
          throw error;
        }
      },
    },
    {
      // One of DevCrew's own pull requests: its failed checks and comments as the ticket of a fix, and its branch
      // fetched into DevCrew's own copy (item 4.3, decision D9). Reads GitHub; writes nothing there. A POST, so only
      // this page can make DevCrew fetch.
      method: "POST",
      pattern: /^\/api\/projects\/([^/]+)\/pull-requests$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const { root } = await project(decodeURIComponent(match[1]!), who);
        const body = await readJson(request);
        const number = body.number;
        if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
          throw new HttpError(400, "Give the pull request's number.");
        }
        try {
          const gh = await gitHubFor(who);
          const fix = await preparePrFix(gh.reader, root, number, gh.prBranches);
          return {
            repository: fix.repository,
            number: fix.number,
            title: fix.title,
            url: fix.url,
            branch: fix.branch,
            commit: fix.commit,
            failures: fix.failures,
            comments: fix.comments,
            ticket: fix.ticket,
          };
        } catch (error) {
          if (error instanceof GitHubError) throw new HttpError(502, error.message);
          if (error instanceof PrFixError || error instanceof PrBranchError) throw new HttpError(400, error.message);
          throw error;
        }
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects\/([^/]+)\/branches$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const { root } = await project(decodeURIComponent(match[1]!), who);
        let list: string;
        let current: string;
        try {
          list = await gitRead(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]);
          current = (await gitRead(root, ["branch", "--show-current"])).trim();
        } catch {
          // Indexed from somewhere else (a container mount, a folder since moved).
          throw new HttpError(400, `This project's folder (${root}) cannot be read on this computer. Add it again from Projects.`);
        }
        const branches = list.split("\n").map((b) => b.trim()).filter(Boolean).slice(0, 200);
        // How many commits each branch has that the main branch (the trunk updated most recently) does not: a branch
        // with none has nothing to review against it. One git call; null when git is too old for %(ahead-behind).
        const trunk = branches.find((b) => TRUNKS.includes(b)) ?? null;
        let ahead: Record<string, number> | null = null;
        if (trunk) {
          try {
            const counts = await gitRead(root, ["for-each-ref", `--format=%(refname:short) %(ahead-behind:${trunk})`, "refs/heads"]);
            ahead = Object.fromEntries(
              counts.split("\n").map((l) => l.trim().split(" ")).filter((p) => p.length === 3).map(([name, n]) => [name!, Number(n)]),
            );
          } catch {
            ahead = null;
          }
        }
        return { branches, current, trunk, ahead };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/plan$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const { root } = await project(text(body, "project"), who);
        const change = await readChange(root, ref(body, "base"), ref(body, "head"));
        if (change.files.length === 0) return { empty: true, skipped: change.skipped.length };
        const prepared = prepareReview(config, change, await spentThisMonth(db));
        return {
          empty: false,
          files: change.files.length,
          added: change.added,
          deleted: change.deleted,
          skipped: change.skipped.length,
          worstCaseUsd: prepared.worstCaseUsd,
          toolCalls: prepared.toolCalls,
          toolCallsMax: REVIEW_TOOL_CALLS,
        };
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/reviews$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const { name, root } = await project(text(body, "project"), who);
        const base = ref(body, "base");
        const head = ref(body, "head");
        // Read and size the change before the job starts, so a change that is
        // empty or over the budget is refused at once, with nothing spent.
        const change = await readChange(root, base, head);
        if (change.files.length === 0) throw new HttpError(400, "That change has nothing to review.");
        prepareReview(config, change, await spentThisMonth(db));
        return start(who, "review", name, "The three reviewers are reading the change.", async (job) => {
          await runReview(
            { db, config, callModel: money.callModelFor(ownerKey(who)), tracer: deps.tracer, index: { repo: name, embed: await embed() } },
            change,
          );
          const logged = await db.query(
            "SELECT id FROM runs WHERE kind = 'review' AND detail->>'headCommit' = $1 ORDER BY id DESC LIMIT 1",
            [change.headCommit],
          );
          job.reviewId = Number(logged.rows[0]?.id);
          job.message = "The review is ready.";
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/reviews$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => {
        // One's own projects' reviews (G5): a person's names, or for the owner every name that is not a person's.
        const owners = await projectOwners(db);
        const people = [...owners].filter(([, owner]) => owner !== "owner");
        const found =
          who.kind === "owner"
            ? await db.query(
                `SELECT id, repo, started_at, duration_ms, cost_usd, ok, detail
                   FROM runs WHERE kind = 'review' AND (repo IS NULL OR NOT (repo = ANY($1))) ORDER BY id DESC LIMIT 50`,
                [people.map(([name]) => name)],
              )
            : await db.query(
                `SELECT id, repo, started_at, duration_ms, cost_usd, ok, detail
                   FROM runs WHERE kind = 'review' AND repo = ANY($1) ORDER BY id DESC LIMIT 50`,
                [people.filter(([, owner]) => owner === ownerKey(who)).map(([name]) => name)],
              );
        const rows: ReviewRow[] = found.rows;
        const decided = await decisionsFor(rows.map((row) => Number(row.id)));
        return rows.map((row) => {
          const view = reviewView(row, config.review.minConfidence, decided.get(Number(row.id)));
          // The list needs the numbers, not the findings.
          const { issues, unsure, ...summary } = view;
          return { ...summary, toDecide: issues.length + unsure.length, decided: Object.keys(view.decisions).length };
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/reviews\/(\d+)$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const row = await reviewRow(match[1]!, who);
        const decided = await decisionsFor([Number(row.id)]);
        return reviewView(row, config.review.minConfidence, decided.get(Number(row.id)));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/reviews\/(\d+)\/decisions$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const row = await reviewRow(match[1]!, who);
        const body = await readJson(request);
        const file = text(body, "file");
        const line = body.line;
        const choice = body.choice;
        if (!CHOICES.includes(choice as Choice)) throw new HttpError(400, "That is not one of the choices.");
        const view = reviewView(row, config.review.minConfidence);
        const known = [...view.issues, ...view.unsure].some((f) => f.file === file && f.line === line);
        if (!known) throw new HttpError(400, "That finding is not part of this review.");
        await db.query(
          `INSERT INTO review_decisions (run_id, file, line, choice) VALUES ($1, $2, $3, $4)
           ON CONFLICT (run_id, file, line) DO UPDATE SET choice = EXCLUDED.choice, decided_at = now()`,
          [view.id, file, line, choice],
        );
        return { ok: true };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/reviews\/(\d+)\/code$/,
      whose: "theirs",
      run: async (match, _request, url, who) => {
        const row = await reviewRow(match[1]!, who);
        const file = url.searchParams.get("file") ?? "";
        const line = Number(url.searchParams.get("line"));
        const { repoRoot, headCommit } = row.detail;
        if (!repoRoot || !headCommit || !Number.isInteger(line) || line < 1) {
          throw new HttpError(400, "The code for that finding cannot be shown.");
        }
        // The same guarded reader the reviewers use: inside the repository,
        // at the reviewed commit, never a symlink or a path with "..".
        const read = await readFileAtCommit(repoRoot, headCommit, file, {
          startLine: Math.max(1, line - 4),
          endLine: line + 4,
          maxBytes: 6000,
          boundary: "code",
        });
        if (!read.ok) throw new HttpError(400, read.text);
        // Without the fence that marks it as untrusted data for a model: a person is reading it.
        const lines = read.text.split("\n").filter((l) => !/^<\/?file-code[\s>]/.test(l));
        return { file, line, text: lines.join("\n") };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/reviews\/(\d+)\/markdown$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const row = await reviewRow(match[1]!, who);
        const { detail } = row;
        const reviewers = (detail.reviewers ?? []) as unknown as ReviewerResult[];
        const markdown = renderReview(
          synthesize(reviewers.flatMap((r) => r.findings ?? []), config.review.minConfidence),
          {
            base: detail.base ?? "",
            head: detail.head ?? "",
            baseCommit: detail.baseCommit ?? "",
            headCommit: detail.headCommit ?? "",
            files: detail.files ?? 0,
            added: detail.added ?? 0,
            deleted: detail.deleted ?? 0,
            skipped: [],
            reviewers,
            model: detail.model ?? config.model,
          },
        );
        return { markdown };
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/proposals$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => {
        // Each with the plan it came from, if any: Implement shows a plan's proposals in its plan, the rest as single
        // changes (2026-12-02, option B of "Proposals by project").
        await loaded;
        return (await ownProposals(who)).map((p) => {
          const fromPlan = planOfProposal(p.id, who);
          return fromPlan ? { ...p, fromPlan } : p;
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/proposals\/([^/]+)$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const id = decodeURIComponent(match[1]!);
        const view = await ownProposal(id, who);
        // Whether "Fix it" can run, and the proposals made by fixing this one (2026-11-23).
        const offer = await fixOffer(view);
        const mine = await ownProposals(who);
        const fixedBy = mine.filter((p) => p.fixes === id).map((p) => ({ id: p.id, status: p.status, startedAt: p.startedAt }));
        await loaded;
        const fromPlan = planOfProposal(id, who);
        // What to do next when it is not ready (2026-12-03): plain rules, no model, with the button that does each step.
        const statusOf = new Map(mine.map((p) => [p.id, p.status]));
        const month = who.kind === "person"
          ? await money.monthOf(ownerKey(who)).then((m) => ({ leftUsd: m.capUsd - m.spentUsd, usd: m.capUsd }))
          : { leftUsd: config.budget.maxUsdPerMonth - (await spentThisMonth(db)), usd: config.budget.maxUsdPerMonth };
        const next = nextSteps(
          { ...view, under: (view.builtOn ?? []).map((l) => ({ spec: l.spec, proposalId: l.proposalId, status: statusOf.get(l.proposalId) ?? "missing" })) },
          {
            owner: who.kind === "owner",
            perChangeUsd: config.budget.maxUsdPerImplement,
            implementerSteps: config.limits.toolCalls.implementer,
            monthLeftUsd: month.leftUsd,
            monthUsd: month.usd,
            fixCan: offer.can,
            ...(fromPlan ? { fromPlan } : {}),
          },
        );
        return {
          ...view,
          ...(fromPlan ? { fromPlan } : {}),
          fix: offer.can ? { can: true, rounds: EXTRA_ROUNDS, limitUsd: config.budget.maxUsdPerImplement, noteChars: FIX_NOTE_CHARS, adviceUsd: Math.min(config.budget.maxUsdPerRun, FIX_ADVICE_MAX_USD) } : { can: false, why: offer.why },
          fixedBy,
          next,
        };
      },
    },
    {
      // Suggests the note for a not-ready proposal's next fix round (2026-11-23): one model call, no tools, under the
      // caps; it changes nothing, the person reads and edits it before "Fix it".
      method: "POST",
      pattern: /^\/api\/proposals\/([^/]+)\/fix-advice$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const view = await ownProposal(decodeURIComponent(match[1]!), who);
        const offer = await fixOffer(view);
        if (!offer.can) throw new HttpError(409, `This proposal cannot be fixed: ${offer.why}`);
        const prepared = await prepareFixAdvisor({ db, config }, adviceInput(view));
        return adviseFix({ db, config, callModel: money.callModelFor(ownerKey(who)) }, prepared, { project: view.project, proposalId: view.id });
      },
    },
    {
      // Fixes a not-ready proposal from its saved work, with the person's note (2026-11-23). Writes a new proposal.
      method: "POST",
      pattern: /^\/api\/proposals\/([^/]+)\/fix$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const body = await readJson(request);
        return startFix(who, { proposal: decodeURIComponent(match[1]!), ...(body.note !== undefined ? { note: body.note } : {}) });
      },
    },
    {
      // A person accepts the files a proposal changed outside its spec (decision D10). Writes only in proposals/.
      method: "POST",
      pattern: /^\/api\/proposals\/([^/]+)\/outside$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const id = decodeURIComponent(match[1]!);
        const body = await readJson(request);
        if (body.accept !== true) throw new HttpError(400, "Send accept: true to accept the files outside the spec.");
        await ownProposal(id, who);
        try {
          await acceptOutsideFiles(proposalsDir, id);
        } catch (error) {
          if (error instanceof ProposalNotFound) throw error;
          throw new HttpError(400, (error as Error).message);
        }
        return readProposal(proposalsDir, id);
      },
    },
    {
      // Drafts a spec from a ticket: one model call, read-only tools. The draft stays in the job for the person to edit.
      method: "POST",
      pattern: /^\/api\/specs$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const ticket = longText(body, "ticket", 4000);
        const { name, root: projectRoot } = await project(text(body, "project"), who);
        const base = ref(body, "base");
        const root = await readAt(projectRoot, base, who);
        const baseCommit = await resolveCommit(root, base);
        // Planned before the job starts, so a ticket over the budget is refused with nothing spent.
        const prepared = await prepareSpecWriter({ db, config, toolNames: readingToolNames(true), project: name }, ticket, root, baseCommit);
        return start(who, "spec", name, "The spec writer is reading the ticket and the project.", async (job) => {
          const tools = readingTools(
            root,
            baseCommit,
            prepared.boundary,
            indexSearchTool(db, { repo: name, embed: await embed() }, prepared.boundary, IMPLEMENTER_TOOL_BYTES),
          );
          const draft = await writeSpecDraft({ db, config, callModel: money.callModelFor(ownerKey(who)), tools, ...watching(job) }, ticket, prepared, { repoRoot: root, base, baseCommit, project: name });
          job.draft = { project: name, base, spec: draft.spec, notes: draft.notes, removed: draft.removed };
          job.message = "The draft is ready for you to read and edit.";
        });
      },
    },
    {
      // The person's plans, newest first, with how many of their specs have run: the way back to approve the next
      // spec once one has run (2026-12-02).
      method: "GET",
      pattern: /^\/api\/plans$/,
      whose: "theirs",
      run: async (_match, _request, _url, who) => {
        await loaded;
        const plans = [...jobs.values()]
          .filter((j) => j.kind === "plan" && j.state === "done" && j.plan && j.plan.specs.length > 1 && jobIsMine(j, who))
          .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        const prOpen = new Set((await ownProposals(who)).filter((p) => p.pullRequest).map((p) => p.id));
        return plans.map((j) => {
          const ran = ranOfPlan(j.id, who);
          const plan = j.plan!;
          const first = plan.specs[0]!.spec;
          const approved = new Set(Object.keys(plan.saved?.approved ?? {}).map(Number));
          const readyAt = (n: number) => ran[`spec-${n}`]?.status === "ready";
          // Each spec where it stands, for the plan's track on Implement: run (ready, pull request open, not ready,
          // stopped), approved and waiting to run, ready to be approved, or waiting for a spec it builds on.
          const specs = plan.specs.map((s) => {
            const r = ran[`spec-${s.number}`];
            const edited = (plan.saved?.specs.find((e) => e.number === s.number)?.spec ?? s.spec) as { title?: string; goal?: string };
            const state = r
              ? r.proposalId && prOpen.has(r.proposalId) ? "pr" : r.status === "ready" ? "ready" : r.status === "not ready" ? "not-ready" : "stopped"
              : approved.has(s.number) ? "approved"
              : s.after.every(readyAt) ? "to-approve"
              : "waits";
            return { number: s.number, title: edited.title ?? edited.goal ?? `Spec ${s.number}`, after: s.after, state, ...(r?.proposalId ? { proposalId: r.proposalId } : {}) };
          });
          return {
            id: j.id,
            project: j.project,
            base: plan.base,
            startedAt: j.startedAt,
            request: first.ticket.split("\n")[0]!.slice(0, 160),
            specs: plan.specs.length,
            ran: Object.keys(ran).length,
            ready: Object.values(ran).filter((r) => r.status === "ready").length,
            track: specs,
            next: specs.filter((s) => s.state === "to-approve" || s.state === "approved").length,
          };
        });
      },
    },
    {
      // Splits a larger request into draft specs: one model call, read-only tools. The plan stays in the job.
      method: "POST",
      pattern: /^\/api\/plans$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const body = await readJson(request);
        const ask = longText(body, "request", 8000);
        const { name, root: projectRoot } = await project(text(body, "project"), who);
        const base = ref(body, "base");
        const root = await readAt(projectRoot, base, who);
        const baseCommit = await resolveCommit(root, base);
        // Planned before the job starts, so a request over the budget is refused with nothing spent.
        const prepared = await preparePlanner({ db, config, toolNames: readingToolNames(true), project: name }, ask, root, baseCommit);
        return start(who, "plan", name, "The planner is reading the request and the project.", async (job) => {
          const tools = readingTools(
            root,
            baseCommit,
            prepared.boundary,
            indexSearchTool(db, { repo: name, embed: await embed() }, prepared.boundary, IMPLEMENTER_TOOL_BYTES),
          );
          const draft = await writePlanDraft({ db, config, callModel: money.callModelFor(ownerKey(who)), tools, ...watching(job) }, ask, prepared, { repoRoot: root, base, baseCommit, project: name });
          job.plan = {
            project: name,
            base,
            // One branch per plan (decision D21, 2026-12-03): the specs are lined up, each built on the one before it, so
            // each next spec is one more commit on the plan's branch and the first spec alone starts it.
            specs: draft.specs.map((p) => ({ number: p.number, after: p.number > 1 ? [p.number - 1] : [], spec: p.spec, removed: p.removed })),
            shared: draft.shared,
            notes: draft.notes,
          };
          job.message = draft.specs.length === 1
            ? "The plan is ready: 1 draft spec for you to read, edit and approve."
            : `The plan is ready: ${draft.specs.length} draft specs for you to read, edit and approve.`;
        });
      },
    },
    {
      // The plan page's work so far (specs as edited, answers, approvals), kept with the plan's job on disk so a
      // restart loses none of it. Spends nothing; a spec is still checked in full when the plan runs.
      method: "POST",
      pattern: /^\/api\/plans\/([0-9a-f]{12})\/state$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const job = await ownJob(match[1]!, who).catch(() => undefined);
        if (!job || job.kind !== "plan" || !job.plan) throw new HttpError(404, "There is no such plan.");
        const body = await readJson(request);
        const numbers = new Set(job.plan.specs.map((s) => s.number));
        if (!Array.isArray(body.specs) || body.specs.length > MAX_PLAN_SPECS) throw new HttpError(400, "Send the plan's specs.");
        const specs = (body.specs as unknown[]).map((s) => {
          const item = (s ?? {}) as { number?: unknown; spec?: unknown };
          if (typeof item.number !== "number" || !numbers.has(item.number) || typeof item.spec !== "object" || item.spec === null) {
            throw new HttpError(400, "Each spec needs its number in this plan and its spec.");
          }
          return { number: item.number, spec: item.spec };
        });
        const approved = typeof body.approved === "object" && body.approved !== null && !Array.isArray(body.approved) ? (body.approved as Record<string, unknown>) : {};
        for (const key of Object.keys(approved)) if (!numbers.has(Number(key))) throw new HttpError(400, `Spec ${key} is not in this plan.`);
        if (JSON.stringify({ specs, approved }).length > 256 * 1024) throw new HttpError(413, "The plan is too large to keep.");
        job.plan.saved = { specs, approved };
        await saveJob(jobsDir, job);
        return { ok: true };
      },
    },
    {
      // Runs the specs the person approved, two at a time under DEVCREW_MAX_USD_PER_PLAN; each writes its own proposal.
      method: "POST",
      pattern: /^\/api\/plans\/run$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => startPlanRun(who, await readJson(request)),
    },
    {
      // Carries on a run DevCrew stopped part-way (2026-11-22): the same request, from its saved steps. What is already
      // written, checked, reviewed or tested is not done again, and is not paid for again.
      method: "POST",
      pattern: /^\/api\/jobs\/([0-9a-f]{12})\/carry-on$/,
      whose: "theirs",
      run: async (match, _request, _url, who) => {
        const from = await ownJob(match[1]!, who);
        if (!from.cutOff || !from.request) throw new HttpError(409, "Only an implement or plan run that DevCrew stopped part-way can carry on.");
        if (from.carriedOnBy) throw new HttpError(409, "This run was already carried on.");
        const job = from.request.route === "plans/run"
          ? await startPlanRun(who, from.request.body, from)
          : from.request.route === "fix"
            ? await startFix(who, from.request.body, from)
            : await startImplement(who, from.request.body, from);
        from.carriedOnBy = job.id;
        void persist(from);
        return job;
      },
    },
    {
      // What an implement run would cost and do, from the approved spec. Spends nothing.
      method: "POST",
      pattern: /^\/api\/implement\/plan$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => {
        const { planned } = await implementPlan(who, await readJson(request));
        return {
          allowanceUsd: planned.allowanceUsd,
          implementerUsd: planned.prepared.plan.allowanceUsd,
          toolCalls: planned.prepared.plan.toolCalls,
          reviewCapUsd: planned.reviewCapUsd,
          shown: planned.prepared.files.filter((f) => f.shown).map((f) => f.path),
        };
      },
    },
    {
      // Runs the implementer on the approved spec; the proposal is written to proposals/, never applied.
      method: "POST",
      pattern: /^\/api\/implement$/,
      whose: "theirs",
      run: async (_match, request, _url, who) => startImplement(who, await readJson(request)),
    },
    {
      // What open-pr would do, for the person to read. Reads GitHub; pushes nothing.
      method: "GET",
      pattern: /^\/api\/proposals\/([^/]+)\/pr$/,
      whose: "theirs",
      run: async (match, _request, url, who) => {
        // ?own=1: a spec built on another as its own pull request, instead of one more commit on its plan's (D21).
        const plan = await prPlan(decodeURIComponent(match[1]!), who, url.searchParams.get("own") === "1");
        return {
          repository: `${plan.github.owner}/${plan.github.repo}`,
          remoteUrl: plan.remoteUrl,
          branch: plan.branch,
          baseBranch: plan.baseBranch,
          // The commit it is built from, in a scratch copy (never the project's working folder), and the description
          // GitHub will show: the person reads both before typing yes (2026-11-28).
          baseCommit: plan.baseCommit,
          body: plan.body,
          fix: plan.fix,
          files: plan.files,
          title: plan.title,
          baseMoved: plan.remoteBaseCommit !== plan.baseCommit,
          // Built on another spec's pull request (2026-11-23): it goes into that one's branch, and can join its stack.
          parent: plan.parent ?? null,
          canJoinStack: plan.parent !== undefined && plan.stackPrs !== undefined && plan.addTo === undefined,
          // One branch per plan (D21): this spec goes onto the pull request of the one under it, as one more commit.
          addTo: plan.addTo ?? null,
          commitTitle: plan.commitTitle,
        };
      },
    },
    {
      // The one write to a target the screen can make (CLAUDE.md): only with the word yes, typed by the person.
      method: "POST",
      pattern: /^\/api\/proposals\/([^/]+)\/pr$/,
      whose: "theirs",
      run: async (match, request, _url, who) => {
        const id = decodeURIComponent(match[1]!);
        const body = await readJson(request);
        if (body.confirm !== "yes") throw new HttpError(400, 'Type yes in the box to push the branch and open the draft pull request.');
        const { plan, gh } = await prPlanWith(id, who, body.own === true);
        const doing = plan.addTo ? `Adding this spec to the pull request on ${plan.branch}.` : `Pushing ${plan.branch} and opening a draft pull request.`;
        return start(who, "pr", plan.github.repo, doing, async (job) => {
          job.proposalId = id;
          job.branch = plan.branch;
          // The person has already typed yes; openPr's own question is answered with that.
          // Joined to the GitHub stack under it only when the person ticked it (2026-11-23).
          const joinStack = body.joinStack === true && plan.parent !== undefined;
          const opened = await openPr(plan, { confirm: async () => true, run: deps.openPrRunner, github: gh.pullRequests, joinStack });
          if (!opened) throw new Error("Nothing was pushed.");
          await recordPullRequest(plan.proposalDir, { url: opened.url, branch: opened.branch, commit: opened.commit, ...(opened.stack ? { stack: opened.stack } : {}), ...(opened.added ? { added: true } : {}) });
          job.prUrl = opened.url;
          const stacked = !opened.stack ? "" : "number" in opened.stack ? ` It is in GitHub stack ${opened.stack.number}.` : ` It was not joined to the GitHub stack: ${opened.stack.notJoined}`;
          job.message = opened.added ? `Added to the plan's draft pull request: ${opened.url}` : `The draft pull request is open: ${opened.url}${stacked}`;
        });
      },
    },
  ];

  // Block and Unblock a person who signed in with GitHub (decision D19, G4): the owner's, on Settings. Block ends their
  // sessions, takes the App's access away and forgets their GitHub at once; their next sign-in is refused until Unblock.
  routes.push({
    // People on Settings (G9): everyone who has signed in with GitHub, their month and the owner's marks, and the
    // people's share of the month. Never a token.
    method: "GET",
    pattern: /^\/api\/people$/,
    whose: "owner-only",
    run: async () => {
      if (!gitHubSignIn) return { on: false, people: [] };
      const spent = new Map((await spendByPerson(db)).map((p) => [p.owner, p.usd]));
      const people = (await listPeople(db)).map((p) => ({ ...p, spentUsd: spent.get(`github:${p.githubId}`) ?? 0 }));
      return {
        on: true,
        people,
        capUsd: config.budget.maxUsdPerPersonMonth,
        peopleSpentUsd: [...spent.values()].reduce((sum, usd) => sum + usd, 0),
        peopleShareUsd: config.budget.maxUsdPerMonth * PEOPLE_SHARE,
      };
    },
  });
  // Trusted (G-D3, G9): a trusted person's projects get test boxes, at their next Refresh.
  routes.push({
    method: "POST",
    pattern: /^\/api\/people\/(\d{1,15})\/(trust|untrust)$/,
    whose: "owner-only",
    run: async (match) => {
      if (!gitHubSignIn) throw new HttpError(404, "Sign in with GitHub is not set up on this screen.");
      const githubId = Number(match[1]);
      const trusting = match[2] === "trust";
      if (!(await setTrusted(db, githubId, trusting))) throw new HttpError(404, "Nobody with that GitHub id has signed in here.");
      return { githubId, trusted: trusting };
    },
  });
  routes.push({
    method: "POST",
    pattern: /^\/api\/people\/(\d{1,15})\/(block|unblock)$/,
    whose: "owner-only",
    run: async (match, _request, _url, who) => {
      if (!gitHubSignIn) throw new HttpError(404, "Sign in with GitHub is not set up on this screen.");
      const githubId = Number(match[1]);
      const blocking = match[2] === "block";
      if (!(await setBlocked(db, githubId, blocking))) throw new HttpError(404, "Nobody with that GitHub id has signed in here.");
      if (blocking) await forgetGitHub(githubId);
      return { githubId, blocked: blocking };
    },
  });

  // The learning section (Mentor v1, item M7), behind the same sign-in (decision L1).
  routes.push(
    ...createLearnApi({
      db,
      config: () => config,
      callModelFor: money.callModelFor,
      readJson: (request) => readJson(request as IncomingMessage),
      // A lesson starts only on one's own project (G5).
      isMine,
      // A finished lesson on a project is sent to the same proposals the Implement page lists (2026-11-28).
      proposalsDir,
      // A lesson from a point of a pull request's review reads that branch from the same copies Implement's fixes use.
      prBranchesFor: async (who: Who) => (await gitHubFor(who)).prBranches,
      ...(deps.lessonsDir ? { lessonsDir: deps.lessonsDir } : {}),
      ...(deps.practiceCopies ? { practiceCopies: deps.practiceCopies } : {}),
      ...(deps.lessonImplement ? { implement: deps.lessonImplement } : {}),
      ...(deps.lessonWritePlan ? { writePlan: deps.lessonWritePlan } : {}),
    }).routes,
  );

  /** The implement plan for a project at a base, from the spec the person approved. Spends nothing. */
  async function implementPlan(who: Who, body: Record<string, unknown>) {
    const spec = approvedSpec(body);
    const { name, root } = await project(text(body, "project"), who);
    const base = ref(body, "base");
    const planned = await planImplement({ db, config, searchAvailable: true, project: name }, await readAt(root, base, who), base, spec);
    return { spec, name, planned };
  }

  /** The open-pr plan for a proposal that exists in proposals/; refusals come back as OpenPrError. */
  /** The open-pr plan for one of who's proposals, made with who's own GitHub access, and that access for the push. */
  async function prPlanWith(id: string, who: Who, own = false) {
    await ownProposal(id, who); // a plain folder name inside proposals/, one's own, or a 404
    const gh = await gitHubFor(who);
    // The plan its spec is part of, when it has several (decision D21): one branch and one pull request for the plan.
    await loaded;
    const planJob = jobs.get(planOfProposal(id, who) ?? "");
    const first = planJob?.plan?.specs[0]?.spec;
    const plan = await planOpenPr(path.join(path.resolve(proposalsDir), id), {
      run: deps.openPrRunner,
      github: gh.pullRequests,
      // A proposal built on another goes into its pull request branch, read into DevCrew's own copy (2026-11-23).
      fetchBranch: (root, branch) => fetchPrBranch(root, branch, gh.prBranches),
      ...(planJob?.plan && first ? { plan: { request: first.ticket, specs: planJob.plan.specs.length } } : {}),
      own,
    });
    return { plan, gh };
  }

  /** The open-pr plan for one of who's proposals; refusals come back as OpenPrError. */
  async function prPlan(id: string, who: Who, own = false) {
    return (await prPlanWith(id, who, own)).plan;
  }

  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://local");
    // The older project names are the owner's before anything is answered (G5): start-up's one write is done first,
    // so it never lands in the middle of someone's request. It ends on its own even when it fails (it says so).
    await oldNamesClaimed;
    try {
      const why = refusal(method, request.headers as Record<string, string | undefined>, allowedHosts, allowedOrigins);
      if (why) throw new HttpError(403, `Refused: ${why}.`);
      if (password !== undefined && method === "POST" && url.pathname === "/api/sign-in") {
        await signIn(request, response, password);
        return;
      }
      if (method === "GET" && url.pathname === "/auth/github/available") {
        json(response, 200, { on: gitHubSignIn !== undefined });
        return;
      }
      if (method === "GET" && url.pathname.startsWith("/auth/github") && (await gitHubRoute(url, request, response))) return;
      const who = whoIs(request);
      const signedOut = who === undefined;

      const asset = method === "GET" ? (signedOut ? SIGN_IN_STATIC : STATIC)[url.pathname] : undefined;
      if (asset) {
        const body = await readFile(path.join(deps.staticDir, asset.file));
        response.writeHead(200, { "Content-Type": asset.type, "Cache-Control": "no-cache" });
        response.end(body);
        return;
      }
      if (signedOut) throw new HttpError(401, "Sign in first: open the screen's address and type its password.");
      if (method === "GET" && url.pathname === "/api/me") {
        json(
          response,
          200,
          who.kind === "owner"
            ? { kind: "owner", signIn: password !== undefined, gitHubSignIn: gitHubSignIn !== undefined }
            : {
                kind: "person",
                login: who.login,
                trusted: (await personMarks(db, who.githubId)).trusted,
                ...(githubApp ? { installUrl: `https://github.com/apps/${githubApp.slug}/installations/new` } : {}),
              },
        );
        return;
      }
      // Sign out (G4): this browser's session ends, for the owner and a person alike. A person's GitHub tokens stay, so
      // a job they left running can still finish.
      if (method === "POST" && url.pathname === "/api/sign-out") {
        const token = sessionToken(request.headers.cookie);
        if (token !== undefined) sessions.delete(token);
        response.setHeader("Set-Cookie", clearedSession());
        json(response, 200, { signedOut: true });
        return;
      }
      // Sign out everywhere and forget my GitHub (G4): every session of that person, their tokens, and the App's access.
      if (method === "POST" && url.pathname === "/api/forget-github") {
        if (who.kind !== "person") throw new HttpError(400, "This is for people who signed in with GitHub. To leave, use Sign out.");
        await forgetGitHub(who.githubId);
        response.setHeader("Set-Cookie", clearedSession());
        json(response, 200, { forgotten: true });
        return;
      }
      for (const route of routes) {
        const match = route.method === method ? url.pathname.match(route.pattern) : null;
        if (match) {
          // Whose the route is (G5): the owner's alone, or the asker's own things, each route checking what it touches.
          if (who.kind === "person" && route.whose !== "theirs") throw new HttpError(403, "Only the owner of this screen can do that.");
          json(response, 200, await route.run(match, request, url, who));
          return;
        }
      }
      throw new HttpError(404, "There is nothing at that address.");
    } catch (error) {
      // A refusal the person can act on: a bad branch, a change over the
      // budget, a missing credential. Anything else is a fault, said loudly.
      const expected =
        error instanceof HttpError ||
        error instanceof LearnError ||
        error instanceof DiffError ||
        error instanceof BudgetError ||
        error instanceof ConfigError ||
        error instanceof ProposalNotFound ||
        error instanceof OpenPrError ||
        error instanceof SpecError ||
        error instanceof SandboxError ||
        error instanceof PrBranchError ||
        error instanceof KeyError ||
        error instanceof SourceError;
      const status = error instanceof HttpError || error instanceof LearnError ? error.status : error instanceof ProposalNotFound ? 404 : expected ? 400 : 500;
      if (!expected) console.error("[web]", error);
      json(response, status, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** Starts the screen. Resolves once it is listening. */
export async function serve(deps: WebDeps): Promise<{ server: Server; url: string }> {
  const { host, port, publicUrl, password } = deps.config.web;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback && password === undefined) {
    // Not refused: a container has to listen on all interfaces to be
    // reachable through a published port. But it must be said.
    console.error(
      `[web] WARNING: listening on ${host}, not on the loopback address. The screen has no sign-in: ` +
        "anyone who can reach this address can start reviews and read their results.",
    );
  }
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const allowedHosts = [...new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `${host}:${actualPort}`])];
  const allowedOrigins = allowedHosts.map((name) => `http://${name}`);
  if (publicUrl !== undefined) {
    // Behind a proxy the browser names the public address, without the screen's own port.
    allowedHosts.push(new URL(publicUrl).host);
    allowedOrigins.push(publicUrl);
  }
  // The limits changed on the Settings page win over .env and the environment from the first request on (2026-12-02).
  // Ones that no longer fit the rest of the settings stop the start, saying why: a lowered limit is never skipped.
  const overrides = await loadOverrides(deps.db);
  const config = Object.keys(overrides).length > 0 ? reloadConfig(deps.envFile ?? ".env", overrides) : deps.config;
  const handle = createApp({ ...deps, config }, allowedHosts, allowedOrigins);
  server.on("request", (request, response) => void handle(request, response));
  return { server, url: publicUrl ?? `http://localhost:${actualPort}` };
}
