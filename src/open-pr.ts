// Opening a draft pull request from a proposal a person has read.
//
// The one write DevCrew makes to a target: after the person types "yes", the
// proposal's own change.patch is rebuilt as a commit, pushed as a NEW branch
// under devcrew/ (never forced, never an existing branch), and opened as a
// DRAFT pull request. It never merges, never pushes to the base or any other
// existing branch, and never marks a pull request ready: a person does that on
// GitHub, after CI and their own review. src/boundaries.test.ts fails if any
// other file pushes or opens a pull request, or if any file merges or forces.
//
// A proposal whose base is a devcrew/* branch is a fix for one of DevCrew's
// own pull requests (v3, item 4.3, decision D9 option (a)): it is pushed as a
// new devcrew/...-fix-... branch and opened as a draft into that devcrew/*
// branch, for a person to merge there. The original branch is never pushed to.
//
// The branch is pushed with the person's own git sign-in. The pull request is
// opened through GitHub's REST API with DEVCREW_GITHUB_PR_TOKEN (decision D13,
// replacing the gh program): a fine-grained token with Pull requests: read and
// write and nothing else, used by this file alone. Before anything is pushed,
// one GET checks that the token is set and can see the repository, so a
// missing or wrong token stops here rather than leaving a branch behind.
// The local target repository is still only read.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withPatchCommit } from "./proposal.ts";
import { readOutsideAcceptance } from "./proposals.ts";
import { gitRead } from "./repo.ts";

const run = promisify(execFile);

/** Every branch DevCrew pushes starts with this, so its branches are easy to find and can never be the base. */
export const BRANCH_PREFIX = "devcrew/";

export class OpenPrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenPrError";
  }
}

export interface GitHubRepo {
  owner: string;
  repo: string;
}

/** A GitHub remote URL (https or ssh), and nothing else. */
export function parseGitHubRemote(url: string): GitHubRepo {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  if (!match || match[2] === "." || match[2] === "..") {
    throw new OpenPrError(`The remote "${url}" is not a GitHub repository; open-pr only works with GitHub.`);
  }
  return { owner: match[1]!, repo: match[2]! };
}

const slugOf = (words: string, max: number): string =>
  words
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");

/** YYYYMMDD-HHMM in UTC. */
const stampOf = (now: Date): string => now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");

/** devcrew/<words of the goal>-<UTC date and time>, safe as a git branch name. */
export function branchName(goal: string, now: Date): string {
  return `${BRANCH_PREFIX}${slugOf(goal, 40) || "change"}-${stampOf(now)}`;
}

/**
 * devcrew/<the pull request branch's words>-fix-<UTC date and time>: the new
 * branch of a fix for one of DevCrew's pull requests (decision D9). A fix of a
 * fix keeps the first branch's words.
 */
export function fixBranchName(prBranch: string, now: Date): string {
  const words = prBranch.slice(BRANCH_PREFIX.length).replace(/(?:-fix)?-\d{8}-\d{4}$/, "");
  return `${BRANCH_PREFIX}${slugOf(words, 36) || "change"}-fix-${stampOf(now)}`;
}

/** Runs a program without a shell; open-pr's git calls go through here, so tests can fake them. */
export type Runner = (program: "git", args: string[], options?: { cwd?: string; input?: string }) => Promise<string>;

export const runProgram: Runner = async (program, args, options = {}) => {
  const pending = run(program, args, { cwd: options.cwd, maxBuffer: 16 * 1024 * 1024 });
  if (options.input !== undefined) {
    pending.child.stdin?.on("error", () => {});
    pending.child.stdin?.end(options.input);
  }
  try {
    return (await pending).stdout;
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new OpenPrError(`${program} is not installed or not on PATH; open-pr needs it.`);
    }
    throw new OpenPrError(`${program} ${args[0]} failed: ${stderr || (error as Error).message}`);
  }
};

/** What open-pr needs from GitHub's API (decision D13); tests give a fake. */
export interface PullRequestApi {
  /** Before anything is pushed: the token is set and can see the repository. Reads only. */
  check(repo: GitHubRepo): Promise<void>;
  /** After the push: opens a DRAFT pull request and returns its web address. */
  openDraft(repo: GitHubRepo, pr: { base: string; head: string; title: string; body: string }): Promise<string>;
}

type ApiFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<Response>;

const PR_TOKEN_HELP =
  "Make a fine-grained GitHub token with access to this repository and Pull requests: read and write, " +
  "and set it as DEVCREW_GITHUB_PR_TOKEN (on the Settings page or in .env).";

/** GitHub's own words about a refusal, on one line and cut short, with the token taken out should it ever appear. */
function githubMessage(data: unknown, token: string): string {
  const d = (data ?? {}) as { message?: unknown; errors?: Array<{ message?: unknown } | string> };
  const parts = [d.message, ...(Array.isArray(d.errors) ? d.errors.map((e) => (typeof e === "string" ? e : e?.message)) : [])];
  const text = parts.filter((p): p is string => typeof p === "string" && p.trim() !== "").join("; ").replace(/\s+/g, " ").trim();
  const safe = text.replaceAll(token, "…").slice(0, 300);
  return safe ? ` (GitHub says: ${safe})` : "";
}

/**
 * GitHub's REST API with the pull-request token: one GET to check the token
 * sees the repository, and one POST that opens a draft. Only to the configured
 * API host; the token goes only into the Authorization header, never into a
 * log or an error message.
 */
export function gitHubPullRequests(options: { apiUrl: string; token?: string; fetchImpl?: ApiFetch; timeoutMs?: number }): PullRequestApi {
  const api = new URL(options.apiUrl);
  const doFetch: ApiFetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const repoUrl = (r: GitHubRepo) =>
    new URL(`${api.pathname.replace(/\/+$/, "")}/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`, api.origin).toString();

  async function call(method: "GET" | "POST", url: string, repo: GitHubRepo, payload?: unknown): Promise<Record<string, unknown>> {
    const token = options.token;
    if (!token) throw new OpenPrError(`open-pr opens the pull request with DEVCREW_GITHUB_PR_TOKEN, which is not set. ${PR_TOKEN_HELP}`);
    const what = method === "GET" ? `Checking the pull-request token on ${repo.owner}/${repo.repo}` : `Opening the pull request on ${repo.owner}/${repo.repo}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "devcrew",
      Authorization: `Bearer ${token}`,
    };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw new OpenPrError(`${what} failed: GitHub could not be reached (${(error as Error).message.replaceAll(token, "…")}).`);
    }
    const data: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const said = githubMessage(data, token);
      const why =
        response.status === 401
          ? `GitHub refused DEVCREW_GITHUB_PR_TOKEN: it is wrong or has expired${said}. ${PR_TOKEN_HELP}`
          : response.status === 403 || response.status === 404
            ? `DEVCREW_GITHUB_PR_TOKEN may not ${method === "GET" ? "see" : "open pull requests on"} ${repo.owner}/${repo.repo}${said}. ${PR_TOKEN_HELP}`
            : `GitHub answered ${response.status}${said}.`;
      throw new OpenPrError(`${what} failed: ${why}`);
    }
    return (data ?? {}) as Record<string, unknown>;
  }

  return {
    async check(repo) {
      await call("GET", repoUrl(repo), repo);
    },
    async openDraft(repo, pr) {
      const data = await call("POST", `${repoUrl(repo)}/pulls`, repo, { title: pr.title, head: pr.head, base: pr.base, body: pr.body, draft: true });
      const url = data.html_url;
      if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new OpenPrError("GitHub opened the pull request but gave no address for it.");
      return url;
    },
  };
}

export interface PrPlan {
  proposalDir: string;
  repoRoot: string;
  remoteUrl: string;
  github: GitHubRepo;
  /** The branch the pull request goes into: the base the proposal was made from. */
  baseBranch: string;
  /** True when the base is a devcrew/* branch: this is a fix for that pull request, merged into its branch (decision D9). */
  fix: boolean;
  /** The commit the proposal was made from. */
  baseCommit: string;
  /** Where the base branch is on GitHub now; differs from baseCommit when it has moved on. */
  remoteBaseCommit: string;
  branch: string;
  files: string[];
  title: string;
  body: string;
  patch: string;
  /** The commit the reviewers read, in DevCrew's scratch repository; the body names it until the real one is pushed. */
  reviewedCommit?: string;
}

interface SavedResult {
  status?: unknown;
  headline?: unknown;
  repoRoot?: unknown;
  base?: unknown;
  baseCommit?: unknown;
  edits?: { files?: unknown; outside?: Array<{ file: string; why: string }> };
  review?: { change?: { headCommit?: unknown } };
}

async function readProposalFile(dir: string, name: string): Promise<string> {
  try {
    return await readFile(path.join(dir, name), "utf8");
  } catch {
    throw new OpenPrError(`${path.join(dir, name)} is missing: give the folder an implement run wrote.`);
  }
}

/** The pull request's description: the result, what the implementer did, the review, and what a person still checks. */
function prBody(
  result: SavedResult,
  spec: { goal: string; forYou?: string[]; decisions?: { question: string; answer: string }[] },
  handoff: string,
  review: string,
  folder: string,
  fixOf?: string,
): string {
  const forYou = (spec.forYou ?? []).map((item) => `- [ ] ${item}`).join("\n");
  // What the person decided before anything was built: the pull request's reviewer sees it too.
  const decided = (spec.decisions ?? []).map((d) => `- **${d.question}** ${d.answer}`).join("\n");
  return [
    "> Draft opened by DevCrew from a proposal a person read and approved. Nothing here is merged: review it, let CI run, and merge it yourself.",
    ...(fixOf
      ? ["", `> **A fix for DevCrew's pull request on \`${fixOf}\`.** It goes into that branch: merging it updates that pull request. DevCrew never pushes to \`${fixOf}\` itself.`]
      : []),
    "",
    `**Goal:** ${spec.goal}`,
    "",
    `**DevCrew's result:** ${String(result.headline)}`,
    "",
    handoff.replace(/^# Handoff from the implementer/m, "## Handoff from the implementer").trim(),
    "",
    review.replace(/^# Review:/m, "## Review:").trim(),
    ...(decided ? ["", "## Decided before building", "", decided] : []),
    ...(forYou ? ["", "## For you to check", "", forYou] : []),
    "",
    `<sub>Proposal folder: \`${path.basename(folder)}\`</sub>`,
  ].join("\n");
}

/**
 * Reads a proposal folder and works out the pull request, refusing anything
 * that is not ready or not safe to push. Reads only; pushes nothing.
 */
export async function planOpenPr(proposalDir: string, deps: { github: PullRequestApi; run?: Runner; now?: Date }): Promise<PrPlan> {
  const runner = deps.run ?? runProgram;
  const dir = path.resolve(proposalDir);
  const result = JSON.parse(await readProposalFile(dir, "result.json")) as SavedResult;
  const spec = JSON.parse(await readProposalFile(dir, "spec.json")) as { title?: string; goal: string; forYou?: string[]; decisions?: { question: string; answer: string }[] };
  if (result.status !== "ready") {
    throw new OpenPrError(
      `This proposal is "${String(result.status)}", not ready: ${String(result.headline)} Only a ready proposal is opened as a pull request.`,
    );
  }
  // Built on other specs' proposals (decision D11): its patch only applies on top of theirs, so a pull request of it
  // alone would not build. Theirs go first.
  const stackedOn = (result as { stackedOn?: unknown }).stackedOn;
  if (Array.isArray(stackedOn) && stackedOn.length > 0) {
    throw new OpenPrError(
      `This proposal is built on the proposal of ${stackedOn.join(" and ")}, so on its own it would not apply. ` +
        "Open and merge that pull request first, then run this spec again on the new base to open its own.",
    );
  }
  // Files outside the spec (decision D10) go to GitHub only after a person accepted exactly these files.
  const outside = result.edits?.outside ?? [];
  if (outside.length > 0) {
    const accepted = await readOutsideAcceptance(dir);
    const same = accepted !== null && outside.every((o) => accepted.files.includes(o.file));
    if (!same) {
      throw new OpenPrError(
        `This proposal changes ${outside.length === 1 ? "a file" : `${outside.length} files`} outside its spec (${outside.map((o) => o.file).join(", ")}). ` +
          "A person must read and accept them first: press Accept these files on the proposal's page.",
      );
    }
  }
  const already = await readFile(path.join(dir, "pr.json"), "utf8").then(
    (text) => (JSON.parse(text) as { url?: string }).url ?? "a pull request",
    () => undefined,
  );
  if (already) throw new OpenPrError(`This proposal is already a pull request: ${already}. One proposal opens one pull request.`);
  const patch = await readProposalFile(dir, "change.patch");
  const handoff = await readProposalFile(dir, "handoff.md");
  const review = await readProposalFile(dir, "review.md");
  if (typeof result.repoRoot !== "string" || typeof result.base !== "string" || typeof result.baseCommit !== "string") {
    throw new OpenPrError(`${path.join(dir, "result.json")} does not name the repository, base and base commit.`);
  }
  const repoRoot = result.repoRoot;
  const baseBranch = result.base;
  const baseCommit = result.baseCommit;

  let remoteUrl: string;
  try {
    remoteUrl = (await gitRead(repoRoot, ["remote", "get-url", "origin"])).trim();
  } catch {
    throw new OpenPrError(`${repoRoot} has no "origin" remote (or is gone): open-pr pushes to origin.`);
  }
  const github = parseGitHubRemote(remoteUrl);
  // The token that will open the pull request is set and can see the repository (D13): checked now, before anything is pushed.
  await deps.github.check(github);

  // The base must be a branch on GitHub: the pull request goes into it.
  const baseLine = (await runner("git", ["ls-remote", "--heads", remoteUrl, `refs/heads/${baseBranch}`])).trim();
  const remoteBaseCommit = baseLine.split(/\s/)[0] ?? "";
  if (!/^[0-9a-f]{40}$/.test(remoteBaseCommit)) {
    throw new OpenPrError(`"${baseBranch}" is not a branch on ${github.owner}/${github.repo}, so a pull request cannot go into it.`);
  }

  // A base on devcrew/ is one of DevCrew's pull requests: this is a fix for it, on a new branch of its own (decision D9).
  const fix = baseBranch.startsWith(BRANCH_PREFIX);
  const branch = fix ? fixBranchName(baseBranch, deps.now ?? new Date()) : branchName(spec.goal, deps.now ?? new Date());
  if (branch === baseBranch || !branch.startsWith(BRANCH_PREFIX)) throw new OpenPrError(`Refusing to push to "${branch}".`);
  if ((await runner("git", ["ls-remote", "--heads", remoteUrl, `refs/heads/${branch}`])).trim() !== "") {
    throw new OpenPrError(`The branch ${branch} already exists on ${github.owner}/${github.repo}; open-pr only pushes new branches.`);
  }

  const files = Array.isArray(result.edits?.files) ? (result.edits.files as unknown[]).map(String) : [];
  // The spec's own title; for a spec without one, the goal's first sentence, cut at a word near 72 characters.
  const sentence = spec.goal.split(/(?<=\.)\s/)[0]!.trim();
  const title = spec.title?.trim() || (sentence.length <= 72 ? sentence : `${sentence.slice(0, 71).replace(/\s+\S*$/, "")}…`);
  return {
    proposalDir: dir,
    repoRoot,
    remoteUrl,
    github,
    baseBranch,
    fix,
    baseCommit,
    remoteBaseCommit,
    branch,
    files,
    title,
    body: prBody(result, spec, handoff, review, dir, fix ? baseBranch : undefined),
    patch,
    reviewedCommit: typeof result.review?.change?.headCommit === "string" ? result.review.change.headCommit : undefined,
  };
}

/** What the person reads before typing "yes". */
export function describePlan(plan: PrPlan): string {
  const moved =
    plan.remoteBaseCommit === plan.baseCommit
      ? ""
      : `\n  Note: ${plan.baseBranch} has moved on GitHub since the proposal (${plan.baseCommit.slice(0, 7)} -> ${plan.remoteBaseCommit.slice(0, 7)}); the pull request may show conflicts.`;
  return [
    `Repository: ${plan.github.owner}/${plan.github.repo} (${plan.remoteUrl})`,
    `New branch:  ${plan.branch}  (pushed new, never forced)`,
    `Into:        ${plan.baseBranch}, as a DRAFT pull request; DevCrew never merges it` +
      (plan.fix ? `\n  A fix for DevCrew's pull request on ${plan.baseBranch}: merging it there updates that pull request.` : ""),
    `Built from:  ${plan.baseCommit.slice(0, 7)} + change.patch from ${path.basename(plan.proposalDir)}`,
    `Files:       ${plan.files.join(", ")}`,
    `Title:       ${plan.title}`,
  ].join("\n") + moved;
}

export interface OpenedPr {
  branch: string;
  commit: string;
  url: string;
}

/**
 * Asks, then pushes the new branch and opens the draft pull request. Nothing is
 * pushed unless `confirm` answers true. If the pull request cannot be opened
 * after the push, the error says which branch is left on GitHub.
 */
export async function openPr(
  plan: PrPlan,
  deps: { confirm: (question: string) => Promise<boolean>; github: PullRequestApi; run?: Runner; scratchRoot?: string },
): Promise<OpenedPr | undefined> {
  const runner = deps.run ?? runProgram;
  if (!(await deps.confirm(`${describePlan(plan)}\n\nType yes to push the branch and open the draft pull request: `))) return undefined;

  const message = `${plan.title}\n\nProposed by DevCrew; approved for a draft pull request by the person who ran open-pr.\nProposal: ${path.basename(plan.proposalDir)}\n`;
  return withPatchCommit(
    plan.repoRoot,
    plan.baseCommit,
    plan.patch,
    message,
    async (built) => {
      // A new branch only: no "+", no --force, and the ref is fully spelled out.
      await runner("git", ["-C", built.dir, "push", plan.remoteUrl, `${built.commit}:refs/heads/${plan.branch}`]);
      let url: string;
      try {
        url = await deps.github.openDraft(plan.github, {
          base: plan.baseBranch,
          head: plan.branch,
          title: plan.title,
          // The review names the scratch commit it read; the same change is pushed as built.commit.
          body: plan.reviewedCommit ? plan.body.replaceAll(plan.reviewedCommit.slice(0, 7), built.commit.slice(0, 7)) : plan.body,
        });
      } catch (error) {
        throw new OpenPrError(
          `The branch ${plan.branch} was pushed, but the pull request could not be opened: ${(error as Error).message} ` +
            `Open it on GitHub from that branch, or delete the branch.`,
        );
      }
      return { branch: plan.branch, commit: built.commit, url };
    },
  );
}
