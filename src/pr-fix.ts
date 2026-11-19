// A fix for one of DevCrew's own pull requests (v3, item 4.3, decision D9
// option (a)).
//
// A failed CI check on a devcrew/* pull request, or a comment on one, becomes
// the ticket of a fix. GitHub is only read (src/github.ts). The branch is
// fetched into DevCrew's own copy (src/pr-branch.ts), never the target. From
// there it is the usual path: the ticket drafts a spec, the person approves
// it, implement builds the fix on the branch, and open-pr, after a typed yes,
// pushes it as a NEW devcrew/*-fix branch with a draft pull request into the
// original branch. Nothing is ever pushed to the original branch.
//
// Everything read here was written by other people or by CI: it becomes ticket
// text, which the spec writer and the implementer get fenced as data and code
// keeps in the spec as received.

import type { Comment, FailedJob, FailedRun, GitHubReader, PullRequest } from "./github.ts";
import { projectRepository, TICKET_CHARS } from "./issue-intake.ts";
import { BRANCH_PREFIX, type GitHubRepo } from "./open-pr.ts";
import { fetchPrBranch, type PrBranchOptions } from "./pr-branch.ts";

/** Failed CI runs on the pull request's latest commit read for their jobs, at most. */
export const MAX_RUNS = 5;
/** Comments kept in the ticket, the most recent ones. */
export const MAX_COMMENTS = 10;
/** The most characters of one comment kept. */
export const COMMENT_CHARS = 1500;

export class PrFixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrFixError";
  }
}

export interface PrFeedback {
  pullRequest: PullRequest;
  /** Failed CI runs on the pull request's latest commit, each with its failed jobs and steps. */
  failures: { run: FailedRun; jobs: FailedJob[] }[];
  /** The conversation and the review comments, oldest first. */
  comments: Comment[];
}

/**
 * Reads what there is to fix on one of DevCrew's pull requests. Refuses a pull
 * request that is not on a devcrew/* branch of this repository, is not open,
 * or has neither a failed check on its latest commit nor a comment.
 */
export async function readPrFeedback(github: GitHubReader, repo: GitHubRepo, number: number): Promise<PrFeedback> {
  const full = `${repo.owner}/${repo.repo}`;
  const pr = await github.pullRequest(repo.owner, repo.repo, number);
  if (!pr.headBranch.startsWith(BRANCH_PREFIX)) {
    throw new PrFixError(`${full}#${number} is not one of DevCrew's pull requests: its branch is "${pr.headBranch}", not devcrew/…. DevCrew only proposes fixes for its own.`);
  }
  if (pr.headRepo.toLowerCase() !== full.toLowerCase()) {
    throw new PrFixError(`${full}#${number} comes from another repository (${pr.headRepo || "a deleted fork"}); DevCrew only reads branches in ${full}.`);
  }
  if (pr.state !== "open") throw new PrFixError(`${full}#${number} is ${pr.state}; a fix goes into an open pull request.`);
  const runs = (await github.failedRuns(repo.owner, repo.repo, pr.headBranch)).filter((r) => r.commit === pr.headCommit).slice(0, MAX_RUNS);
  const failures: PrFeedback["failures"] = [];
  for (const run of runs) failures.push({ run, jobs: await github.failedJobs(repo.owner, repo.repo, run.id) });
  const comments = await github.pullRequestComments(repo.owner, repo.repo, number);
  if (failures.length === 0 && comments.length === 0) {
    throw new PrFixError(
      `${full}#${number} has no failed check on its latest commit (${pr.headCommit.slice(0, 7)}) and no comment, so there is nothing to fix.`,
    );
  }
  return { pullRequest: pr, failures, comments };
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max).trimEnd()} …(cut)`);

/**
 * The ticket for the fix: which pull request and branch, the failed checks
 * (names of the jobs and steps; the logs stay on GitHub), and the most recent
 * comments, cut to TICKET_CHARS. Only what GitHub says; nothing is acted on.
 */
export function prFixTicket(feedback: PrFeedback, repo: GitHubRepo): string {
  const pr = feedback.pullRequest;
  const at = pr.headCommit.slice(0, 7);
  const lines = [
    `Fix for GitHub pull request ${repo.owner}/${repo.repo}#${pr.number}: ${pr.title}`,
    `DevCrew opened it from the branch ${pr.headBranch}, now at ${at}. Its change is already on that branch: this ticket asks for a fix on top of it.`,
  ];
  if (feedback.failures.length > 0) {
    lines.push("", `Failed CI checks on ${at}:`);
    for (const { run, jobs } of feedback.failures) {
      if (jobs.length === 0) lines.push(`- ${run.name}: failed (${run.url})`);
      for (const job of jobs) {
        const steps = job.steps.length > 0 ? ` at ${job.steps.map((s) => `"${s}"`).join(", ")}` : "";
        lines.push(`- ${run.name} / ${job.name}: failed${steps} (${job.url || run.url})`);
      }
    }
    lines.push("(DevCrew reads which steps failed, not their logs: paste the lines that matter here before drafting the spec.)");
  }
  if (feedback.comments.length > 0) {
    const kept = feedback.comments.slice(-MAX_COMMENTS);
    const older = feedback.comments.length - kept.length;
    lines.push("", `Comments on the pull request, oldest first${older > 0 ? ` (${older} older left out)` : ""}:`);
    for (const c of kept) {
      const where = c.kind === "review" && c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : "";
      const text = cut(c.body.replace(/\r\n/g, "\n").trim(), COMMENT_CHARS).replace(/\n/g, "\n  ");
      lines.push(`- ${c.author}${where}: ${text}`);
    }
  }
  const full = lines.join("\n");
  if (full.length <= TICKET_CHARS) return full;
  const note = `\n\n(The rest is on ${pr.url}.)`;
  return `${full.slice(0, TICKET_CHARS - note.length).trimEnd()}${note}`;
}

export interface PrFix {
  repository: string;
  number: number;
  title: string;
  url: string;
  /** The pull request's devcrew/* branch: the base of the fix. */
  branch: string;
  /** The commit the branch is at, in DevCrew's copy. */
  commit: string;
  /** DevCrew's copy of the branch, read instead of the target for this base. */
  repoRoot: string;
  failures: number;
  comments: number;
  ticket: string;
}

/**
 * Reads one of DevCrew's pull requests in the project at `targetRoot`, fetches
 * its branch into DevCrew's own copy, and returns the ticket for a fix. Reads
 * GitHub and the target; writes only DevCrew's copy.
 */
export async function preparePrFix(github: GitHubReader, targetRoot: string, number: number, options: PrBranchOptions = {}): Promise<PrFix> {
  let repo: GitHubRepo;
  try {
    repo = await projectRepository(targetRoot);
  } catch (error) {
    throw new PrFixError((error as Error).message);
  }
  const feedback = await readPrFeedback(github, repo, number);
  const pr = feedback.pullRequest;
  const fetched = await fetchPrBranch(targetRoot, pr.headBranch, options);
  if (fetched.commit !== pr.headCommit) {
    throw new PrFixError(
      `${pr.headBranch} moved while DevCrew read it (GitHub said ${pr.headCommit.slice(0, 7)}, the fetch got ${fetched.commit.slice(0, 7)}). Read the pull request again.`,
    );
  }
  return {
    repository: `${repo.owner}/${repo.repo}`,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    branch: pr.headBranch,
    commit: fetched.commit,
    repoRoot: fetched.repoRoot,
    failures: feedback.failures.reduce((n, f) => n + Math.max(1, f.jobs.length), 0),
    comments: feedback.comments.length,
    ticket: prFixTicket(feedback, repo),
  };
}
