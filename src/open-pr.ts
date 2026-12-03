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
// A proposal built on other specs' proposals (decision D11) goes into the
// pull request of the one right under it, so it shows only its own change
// (2026-11-23). That one must already be a pull request, and its branch on
// GitHub must hold exactly the files this was built and tested on. If the
// person ticks it, the new pull request is also joined to that one's GitHub
// stack (decided by Abdulrahman, 2026-11-23), so GitHub moves it down after
// each merge. A stack is a straight line: one with something on top already
// is not joined, and the pull request stays a plain one.
//
// One token does it all (decision D18, 2026-11-30, replacing D13's second
// token): DEVCREW_GITHUB_TOKEN pushes the branch, sent to github.com as a git
// header for that one command, and opens the pull request through GitHub's
// REST API. It needs Contents and Pull requests: read and write. Before
// anything is pushed, one GET checks that the token is set and can see the
// repository, so a missing or wrong token stops here rather than leaving a
// branch behind.
// The local target repository is still only read.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withPatchCommit } from "./proposal.ts";
import { fetchPrBranch, treeOf } from "./pr-branch.ts";
import { type PullRequestRecord, readBuiltOn, readOutsideAcceptance } from "./proposals.ts";
import { gitRead } from "./repo.ts";
import { gitTokenOptions, hideToken } from "./github.ts";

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
 * devcrew/plan-<words of the plan's request>-<UTC date and time>: the one branch of a plan (decision D21), opened by its
 * first spec's pull request; each next spec adds one commit to it.
 */
export function planBranchName(request: string, now: Date): string {
  // Cut at a whole word: a plan's request is usually long.
  const whole = slugOf(request, 200);
  const words = whole.length <= 36 ? whole : whole.slice(0, 37).replace(/-[^-]*$/, "");
  return `${BRANCH_PREFIX}plan-${words || "change"}-${stampOf(now)}`;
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

/** git's own command in an argument list: the first word that is not an option or an option's value (-c x, -C dir). */
const commandOf = (args: string[]): string => args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "-C") ?? args[0] ?? "";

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
    throw new OpenPrError(`${program} ${commandOf(args)} failed: ${stderr || (error as Error).message}`);
  }
};

/** What open-pr needs from GitHub (decisions D13 and D18); tests give a fake. */
export interface PullRequestApi {
  /**
   * Runs git against github.com with the token (ls-remote, push), its errors cleaned of it (decision D18). Fakes
   * leave it out, and git then runs as it is, against the tests' own repositories.
   */
  git?(run: Runner, args: string[]): Promise<string>;
  /** Before anything is pushed: the token is set and can see the repository. Reads only. */
  check(repo: GitHubRepo): Promise<void>;
  /** After the push: opens a DRAFT pull request and returns its web address. */
  openDraft(repo: GitHubRepo, pr: { base: string; head: string; title: string; body: string }): Promise<string>;
  /** The GitHub stack a pull request is in, bottom first, or null (2026-11-23). Reads only. */
  stackOf?(repo: GitHubRepo, pr: number): Promise<{ number: number; pullRequests: number[] } | null>;
  /** Joins pull requests, bottom first, into a new GitHub stack. */
  createStack?(repo: GitHubRepo, prs: number[]): Promise<{ number: number }>;
  /** Puts pull requests on top of a GitHub stack. */
  addToStack?(repo: GitHubRepo, stack: number, prs: number[]): Promise<{ number: number }>;
}

/** The pull request number in a GitHub pull request address, or undefined. */
export function prNumberOf(url: string): number | undefined {
  const m = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)\/?$/.exec(url);
  return m ? Number(m[1]) : undefined;
}

/**
 * Joins a new pull request to the GitHub stack of the one under it (2026-11-23): onto that stack when the one under
 * it is its top, as a new stack of the whole chain when it is in none. A stack is a straight line, so one with
 * something on top already is not joined, and why is said. Never throws: the pull request is open either way.
 */
export async function joinStack(api: PullRequestApi, repo: GitHubRepo, chain: readonly number[], pr: number): Promise<{ number: number } | { notJoined: string }> {
  const under = chain.at(-1);
  if (under === undefined) return { notJoined: "it is not built on another pull request" };
  if (!api.stackOf || !api.createStack || !api.addToStack) return { notJoined: "this DevCrew cannot join GitHub stacks" };
  try {
    const stack = await api.stackOf(repo, under);
    if (stack) {
      const top = stack.pullRequests.at(-1);
      if (top !== under) {
        return { notJoined: `#${under} already has #${top} on top of it in its GitHub stack. A stack is a straight line, so this one stays a plain pull request into #${under}'s branch.` };
      }
      return { number: (await api.addToStack(repo, stack.number, [pr])).number };
    }
    return { number: (await api.createStack(repo, [...chain, pr])).number };
  } catch (error) {
    return { notJoined: (error as Error).message };
  }
}

type ApiFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<Response>;

/** The API version GitHub's stacks need (its stacks reference, read 2026-11-23). */
const STACKS_API_VERSION = "2026-03-10";

const PR_TOKEN_HELP =
  "DEVCREW_GITHUB_TOKEN must be a fine-grained GitHub token with access to this repository and " +
  "Contents and Pull requests: read and write. Set it on the Settings page or in .env.";
const NO_TOKEN = `open-pr pushes the branch and opens the pull request with DEVCREW_GITHUB_TOKEN, which is not set. ${PR_TOKEN_HELP}`;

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

  async function call(
    method: "GET" | "POST",
    url: string,
    repo: GitHubRepo,
    payload?: unknown,
    // GitHub stacks are in a newer version of the API than the rest (2026-11-23).
    how: { what?: string; version?: string } = {},
  ): Promise<Record<string, unknown>> {
    const token = options.token;
    if (!token) throw new OpenPrError(NO_TOKEN);
    const what = how.what ?? (method === "GET" ? `Checking the GitHub token on ${repo.owner}/${repo.repo}` : `Opening the pull request on ${repo.owner}/${repo.repo}`);
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": how.version ?? "2022-11-28",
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
          ? `GitHub refused DEVCREW_GITHUB_TOKEN: it is wrong or has expired${said}. ${PR_TOKEN_HELP}`
          : response.status === 403 || response.status === 404
            ? `DEVCREW_GITHUB_TOKEN may not ${method === "GET" ? "see" : "open pull requests on"} ${repo.owner}/${repo.repo}${said}. ${PR_TOKEN_HELP}`
            : `GitHub answered ${response.status}${said}.`;
      throw new OpenPrError(`${what} failed: ${why}`);
    }
    return (data ?? {}) as Record<string, unknown>;
  }

  return {
    async git(runGit, args) {
      const token = options.token;
      if (!token) throw new OpenPrError(NO_TOKEN);
      try {
        return await runGit("git", [...gitTokenOptions(token), ...args]);
      } catch (error) {
        throw new OpenPrError(`${hideToken((error as Error).message, token)} ${PR_TOKEN_HELP}`);
      }
    },
    async check(repo) {
      await call("GET", repoUrl(repo), repo);
    },
    async openDraft(repo, pr) {
      const data = await call("POST", `${repoUrl(repo)}/pulls`, repo, { title: pr.title, head: pr.head, base: pr.base, body: pr.body, draft: true });
      const url = data.html_url;
      if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new OpenPrError("GitHub opened the pull request but gave no address for it.");
      return url;
    },
    async stackOf(repo, pr) {
      const data = await call("GET", `${repoUrl(repo)}/stacks?pull_request=${pr}`, repo, undefined, { what: `Reading the GitHub stack of #${pr}`, version: STACKS_API_VERSION });
      const first = (Array.isArray(data) ? data[0] : undefined) as { number?: unknown; pull_requests?: Array<{ number?: unknown }> } | undefined;
      if (!first || typeof first.number !== "number") return null;
      return { number: first.number, pullRequests: (first.pull_requests ?? []).map((p) => Number(p.number)) };
    },
    async createStack(repo, prs) {
      const data = await call("POST", `${repoUrl(repo)}/stacks`, repo, { pull_requests: prs }, { what: `Joining #${prs.join(", #")} as a GitHub stack`, version: STACKS_API_VERSION });
      if (typeof data.number !== "number") throw new OpenPrError("GitHub made the stack but gave no number for it.");
      return { number: data.number };
    },
    async addToStack(repo, stack, prs) {
      const data = await call("POST", `${repoUrl(repo)}/stacks/${stack}/add`, repo, { pull_requests: prs }, { what: `Putting #${prs.join(", #")} on GitHub stack ${stack}`, version: STACKS_API_VERSION });
      return { number: typeof data.number === "number" ? data.number : stack };
    },
  };
}

export interface PrPlan {
  proposalDir: string;
  repoRoot: string;
  remoteUrl: string;
  /** Where the branch is pushed: GitHub's https address of the repository (decision D18). */
  pushUrl: string;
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
  /** The commit's first line: the spec's own title (a plan's first pull request is titled after the plan). */
  commitTitle: string;
  body: string;
  patch: string;
  /** The commit the reviewers read, in DevCrew's scratch repository; the body names it until the real one is pushed. */
  reviewedCommit?: string;
  /** Built on another spec's proposal (2026-11-23): the one right under it, whose pull request branch this goes into. */
  parent?: { spec: string; proposalId: string; url: string; branch: string };
  /**
   * One branch per plan (decision D21, 2026-12-03): set when this spec is added to the pull request of the spec right
   * under it, as one more commit on that branch (`branch`, which already exists), never forced; no new pull request.
   */
  addTo?: { spec: string; url: string };
  /** The pull request numbers of every proposal under it, bottom first, when all are known: what a GitHub stack joins. */
  stackPrs?: number[];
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
  parent?: PrPlan["parent"],
  plan?: { request: string; specs: number },
): string {
  const forYou = (spec.forYou ?? []).map((item) => `- [ ] ${item}`).join("\n");
  // What the person decided before anything was built: the pull request's reviewer sees it too.
  const decided = (spec.decisions ?? []).map((d) => `- **${d.question}** ${d.answer}`).join("\n");
  // People outside read this on GitHub, so it names the product, Your Agentors, never the repository's name (CLAUDE.md).
  return [
    "> Draft opened by Your Agentors from a proposal a person read and approved. Nothing here is merged: review it, let CI run, and merge it yourself.",
    ...(fixOf
      ? ["", `> **A fix for Your Agentors' pull request on \`${fixOf}\`.** It goes into that branch: merging it updates that pull request. Your Agentors never pushes to \`${fixOf}\` itself.`]
      : []),
    ...(parent
      ? ["", `> **Built on ${parent.spec}'s pull request (${parent.url}).** It goes into that branch, so it shows only its own change. Merge that one first.`]
      : []),
    ...(plan
      ? ["", `> **A plan of ${plan.specs} specs, on one branch.** This pull request starts with its first spec. Your Agentors adds each next spec here as one more commit, after a person reads it and types yes; merge it once the plan is done. The plan: ${plan.request}`]
      : []),
    "",
    `**Goal:** ${spec.goal}`,
    "",
    `**Your Agentors' result:** ${String(result.headline)}`,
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
export async function planOpenPr(
  proposalDir: string,
  deps: {
    github: PullRequestApi;
    run?: Runner;
    now?: Date;
    /** Reads a devcrew/* branch from GitHub into DevCrew's own copy (src/pr-branch.ts fetchPrBranch); tests give their own. */
    fetchBranch?: (targetRoot: string, branch: string) => Promise<{ repoRoot: string; commit: string }>;
    /**
     * The plan this proposal's spec is part of, when it has more than one spec (decision D21): its first pull request is
     * named after the plan, says the next specs come as commits on it, and carries the plan's request as its title.
     */
    plan?: { request: string; specs: number };
    /**
     * A spec built on another: its own pull request into that one's branch, as before 2026-12-03 (and only then can it
     * join a GitHub stack, D16), instead of one more commit on the plan's one branch (D21, the default).
     */
    own?: boolean;
  },
): Promise<PrPlan> {
  const runner = deps.run ?? runProgram;
  const dir = path.resolve(proposalDir);
  const result = JSON.parse(await readProposalFile(dir, "result.json")) as SavedResult;
  const spec = JSON.parse(await readProposalFile(dir, "spec.json")) as { title?: string; goal: string; forYou?: string[]; decisions?: { question: string; answer: string }[] };
  if (result.status !== "ready") {
    throw new OpenPrError(
      `This proposal is "${String(result.status)}", not ready: ${String(result.headline)} Only a ready proposal is opened as a pull request.`,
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
  let repoRoot = result.repoRoot;
  let baseBranch = result.base;
  let baseCommit = result.baseCommit;
  // Built on other specs' proposals (decision D11): it goes into the pull request of the one right under it (2026-11-23).
  const stackedOn = (result as { stackedOn?: unknown }).stackedOn;
  let parent: PrPlan["parent"];
  let stackPrs: number[] | undefined;
  if (Array.isArray(stackedOn) && stackedOn.length > 0) {
    ({ repoRoot, baseBranch, baseCommit, parent, stackPrs } = await underPullRequest(dir, result, stackedOn.map(String), deps.fetchBranch ?? fetchPrBranch));
  }

  let remoteUrl: string;
  try {
    remoteUrl = (await gitRead(repoRoot, ["remote", "get-url", "origin"])).trim();
  } catch {
    throw new OpenPrError(`${repoRoot} has no "origin" remote (or is gone): open-pr pushes to origin.`);
  }
  const github = parseGitHubRemote(remoteUrl);
  // The token that will push and open the pull request is set and can see the repository: checked now, before anything is pushed.
  await deps.github.check(github);
  // GitHub is reached at its https address, with the token (decision D18), whatever form the origin is written in.
  const pushUrl = `https://github.com/${github.owner}/${github.repo}.git`;
  const git = (args: string[]) => (deps.github.git ? deps.github.git(runner, args) : runner("git", args));

  // The base must be a branch on GitHub: the pull request goes into it.
  const baseLine = (await git(["ls-remote", "--heads", pushUrl, `refs/heads/${baseBranch}`])).trim();
  const remoteBaseCommit = baseLine.split(/\s/)[0] ?? "";
  if (!/^[0-9a-f]{40}$/.test(remoteBaseCommit)) {
    throw new OpenPrError(`"${baseBranch}" is not a branch on ${github.owner}/${github.repo}, so a pull request cannot go into it.`);
  }

  // One branch per plan (decision D21): built on the spec right under it, it is one more commit on that one's branch,
  // which GitHub must still hold exactly as it was built on (the push is refused otherwise: never forced).
  const addTo = parent !== undefined && !deps.own ? { spec: parent.spec, url: parent.url } : undefined;
  if (addTo && parent && remoteBaseCommit !== baseCommit) {
    throw new OpenPrError(`${parent.spec}'s branch ${parent.branch} has moved on GitHub since this proposal was built on it. Run this spec again on top of it.`);
  }
  // A base on devcrew/ is one of DevCrew's pull requests: this is a fix for it, on a new branch of its own (decision D9).
  const fix = parent === undefined && baseBranch.startsWith(BRANCH_PREFIX);
  const firstOfPlan = parent === undefined && !fix && deps.plan !== undefined && deps.plan.specs > 1 ? deps.plan : undefined;
  const now = deps.now ?? new Date();
  const branch = addTo && parent ? parent.branch
    : fix ? fixBranchName(baseBranch, now)
    : firstOfPlan ? planBranchName(firstOfPlan.request, now)
    : branchName(spec.goal, now);
  if (!branch.startsWith(BRANCH_PREFIX) || (!addTo && branch === baseBranch)) throw new OpenPrError(`Refusing to push to "${branch}".`);
  if (!addTo && (await git(["ls-remote", "--heads", pushUrl, `refs/heads/${branch}`])).trim() !== "") {
    throw new OpenPrError(`The branch ${branch} already exists on ${github.owner}/${github.repo}; open-pr only pushes new branches.`);
  }

  const files = Array.isArray(result.edits?.files) ? (result.edits.files as unknown[]).map(String) : [];
  // The spec's own title; for a spec without one, the goal's first sentence, cut at a word near 72 characters.
  const sentence = spec.goal.split(/(?<=\.)\s/)[0]!.trim();
  const cut = (text: string) => (text.length <= 72 ? text : `${text.slice(0, 71).replace(/\s+\S*$/, "")}…`);
  const specTitle = spec.title?.trim() || cut(sentence);
  // A plan's first pull request carries the plan's request as its title: the next specs come as commits on it (D21).
  const title = firstOfPlan ? cut(firstOfPlan.request.split("\n")[0]!.trim()) : specTitle;
  return {
    proposalDir: dir,
    repoRoot,
    remoteUrl,
    pushUrl,
    github,
    baseBranch,
    fix,
    baseCommit,
    remoteBaseCommit,
    branch,
    files,
    title,
    body: prBody(result, spec, handoff, review, dir, fix ? baseBranch : undefined, parent, firstOfPlan),
    commitTitle: specTitle,
    patch,
    reviewedCommit: typeof result.review?.change?.headCommit === "string" ? result.review.change.headCommit : undefined,
    ...(parent ? { parent } : {}),
    ...(stackPrs ? { stackPrs } : {}),
    ...(addTo ? { addTo } : {}),
  };
}

/**
 * Where a proposal built on others goes (2026-11-23): the pull request branch of the proposal right under it, read
 * from GitHub into DevCrew's own copy, and only when it holds exactly the files this was built and tested on.
 */
async function underPullRequest(
  dir: string,
  result: SavedResult,
  stackedOn: string[],
  fetchBranch: (targetRoot: string, branch: string) => Promise<{ repoRoot: string; commit: string }>,
): Promise<{ repoRoot: string; baseBranch: string; baseCommit: string; parent: NonNullable<PrPlan["parent"]>; stackPrs: number[] | undefined }> {
  const record = await readBuiltOn(dir).catch(() => undefined);
  if (!record || record.builtOn.length === 0) {
    throw new OpenPrError(
      `This proposal is built on ${stackedOn.join(" and ")}, but DevCrew does not know yet exactly which of their proposals. ` +
        "Run a spec of its plan that builds on it, or run it again: DevCrew then works them out and checks them file for file.",
    );
  }
  const proposalsDir = path.dirname(dir);
  const prOf = (id: string): Promise<PullRequestRecord | null> =>
    readFile(path.join(proposalsDir, id, "pr.json"), "utf8").then((t) => JSON.parse(t) as PullRequestRecord, () => null);
  const under = record.builtOn.at(-1)!;
  const underPr = await prOf(under.proposalId);
  if (!underPr) {
    throw new OpenPrError(
      `This proposal is built on ${under.spec}'s proposal (${under.proposalId}), which is not a pull request yet. ` +
        "Open that one first: this one then goes into its branch and shows only its own change.",
    );
  }
  // The real repository is the one the bottom of the chain was made from; the others were made in DevCrew's own copy.
  const bottom = JSON.parse(await readProposalFile(path.join(proposalsDir, record.builtOn[0]!.proposalId), "result.json")) as SavedResult;
  if (typeof bottom.repoRoot !== "string") throw new OpenPrError(`${record.builtOn[0]!.proposalId} does not name its repository.`);
  let fetched: { repoRoot: string; commit: string };
  try {
    fetched = await fetchBranch(bottom.repoRoot, underPr.branch);
  } catch (error) {
    throw new OpenPrError(
      `${under.spec}'s pull request branch ${underPr.branch} could not be read from GitHub: ${(error as Error).message} ` +
        "If that pull request was merged, run this spec again on the new base.",
    );
  }
  // Exactly what this was built and tested on, file for file.
  let same: boolean;
  try {
    same = (await treeOf(String(result.repoRoot), String(result.baseCommit))) === (await treeOf(fetched.repoRoot, fetched.commit));
  } catch (error) {
    throw new OpenPrError(`What this proposal was built on could not be compared with ${underPr.branch}: ${(error as Error).message}`);
  }
  if (!same) {
    throw new OpenPrError(
      `${under.spec}'s branch ${underPr.branch} on GitHub no longer holds exactly what this proposal was built and tested on: it has changed since. ` +
        "Run this spec again on top of it.",
    );
  }
  const numbers = await Promise.all(
    record.builtOn.map(async (link) => {
      const pr = await prOf(link.proposalId);
      return pr ? prNumberOf(pr.url) : undefined;
    }),
  );
  return {
    repoRoot: fetched.repoRoot,
    baseBranch: underPr.branch,
    baseCommit: fetched.commit,
    parent: { spec: under.spec, proposalId: under.proposalId, url: underPr.url, branch: underPr.branch },
    stackPrs: numbers.every((n): n is number => n !== undefined) ? numbers : undefined,
  };
}

/** What the person reads before typing "yes". */
export function describePlan(plan: PrPlan): string {
  const moved =
    plan.remoteBaseCommit === plan.baseCommit
      ? ""
      : `\n  Note: ${plan.baseBranch} has moved on GitHub since the proposal (${plan.baseCommit.slice(0, 7)} -> ${plan.remoteBaseCommit.slice(0, 7)}); the pull request may show conflicts.`;
  if (plan.addTo) {
    return [
      `Repository: ${plan.github.owner}/${plan.github.repo} (${plan.remoteUrl})`,
      `Adds to:     ${plan.branch}  (one more commit, never forced)`,
      `  The pull request of ${plan.addTo.spec} (${plan.addTo.url}), the plan's one branch: no new pull request. DevCrew never merges it.`,
      `Built from:  ${plan.baseCommit.slice(0, 7)} + change.patch from ${path.basename(plan.proposalDir)}`,
      `Files:       ${plan.files.join(", ")}`,
      `Commit:      ${plan.commitTitle}`,
    ].join("\n");
  }
  return [
    `Repository: ${plan.github.owner}/${plan.github.repo} (${plan.remoteUrl})`,
    `New branch:  ${plan.branch}  (pushed new, never forced)`,
    `Into:        ${plan.baseBranch}, as a DRAFT pull request; DevCrew never merges it` +
      (plan.fix ? `\n  A fix for DevCrew's pull request on ${plan.baseBranch}: merging it there updates that pull request.` : "") +
      (plan.parent ? `\n  Built on ${plan.parent.spec}'s pull request (${plan.parent.url}): it shows only its own change. Merge that one first.` : ""),
    `Built from:  ${plan.baseCommit.slice(0, 7)} + change.patch from ${path.basename(plan.proposalDir)}`,
    `Files:       ${plan.files.join(", ")}`,
    `Title:       ${plan.title}`,
  ].join("\n") + moved;
}

export interface OpenedPr {
  branch: string;
  commit: string;
  url: string;
  /** Joined to a GitHub stack, when the person asked: its number, or why it was not joined. */
  stack?: { number: number } | { notJoined: string };
  /** Added to the plan's pull request as one more commit (decision D21): no pull request of its own. */
  added?: true;
}

/**
 * Asks, then pushes the new branch and opens the draft pull request. Nothing is
 * pushed unless `confirm` answers true. If the pull request cannot be opened
 * after the push, the error says which branch is left on GitHub.
 */
export async function openPr(
  plan: PrPlan,
  deps: {
    confirm: (question: string) => Promise<boolean>;
    github: PullRequestApi;
    run?: Runner;
    scratchRoot?: string;
    /** Also join it to the GitHub stack of the pull request under it: only when the person ticked it (2026-11-23). */
    joinStack?: boolean;
  },
): Promise<OpenedPr | undefined> {
  const runner = deps.run ?? runProgram;
  const question = plan.addTo ? "Type yes to add this commit to the plan's pull request: " : "Type yes to push the branch and open the draft pull request: ";
  if (!(await deps.confirm(`${describePlan(plan)}\n\n${question}`))) return undefined;

  // The commit is on GitHub too: it names Your Agentors, as the description does.
  const message = `${plan.commitTitle}\n\nProposed by Your Agentors; approved for a draft pull request by the person who ran open-pr.\nProposal: ${path.basename(plan.proposalDir)}\n`;
  return withPatchCommit(
    plan.repoRoot,
    plan.baseCommit,
    plan.patch,
    message,
    async (built) => {
      // No "+", no --force, and the ref is fully spelled out. With the token (decision D18). A new branch, or, for a spec
      // added to its plan's pull request (D21), one commit on top of that branch: git refuses it unless GitHub's branch is
      // still exactly the commit it was built on, so nothing there is ever overwritten.
      const push = ["-C", built.dir, "push", plan.pushUrl, `${built.commit}:refs/heads/${plan.branch}`];
      try {
        await (deps.github.git ? deps.github.git(runner, push) : runner("git", push));
      } catch (error) {
        if (!plan.addTo) throw error;
        throw new OpenPrError(`${plan.branch} has changed on GitHub since this was built on it, so nothing was pushed: ${(error as Error).message} Run this spec again on top of it.`);
      }
      if (plan.addTo) return { branch: plan.branch, commit: built.commit, url: plan.addTo.url, added: true };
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
      // Open now either way; joining the stack is asked for apart, and if it fails the pull request stays a plain one.
      const number = prNumberOf(url);
      const stack =
        deps.joinStack && plan.parent
          ? plan.stackPrs && number !== undefined
            ? await joinStack(deps.github, plan.github, plan.stackPrs, number)
            : { notJoined: "the pull requests under it are not all known" }
          : undefined;
      return { branch: plan.branch, commit: built.commit, url, ...(stack ? { stack } : {}) };
    },
  );
}
