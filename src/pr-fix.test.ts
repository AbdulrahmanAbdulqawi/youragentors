// What DevCrew reads from one of its own pull requests (item 4.3), with a
// fake GitHub: which pull requests it takes, what it reads, and the ticket it
// makes. The branch fetch is tested in pr-branch.test.ts, the whole flow on
// the screen in web.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Comment, FailedRun, GitHubReader, PullRequest } from "./github.ts";
import { TICKET_CHARS } from "./issue-intake.ts";
import { COMMENT_CHARS, MAX_COMMENTS, prFixTicket, PrFixError, readPrFeedback } from "./pr-fix.ts";

const repo = { owner: "acme", repo: "shop" };
const HEAD = "a".repeat(40);
const BRANCH = "devcrew/raise-a-20261118-0900";

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 12, title: "Raise a", state: "open", draft: true, author: "abdul", headBranch: BRANCH, headCommit: HEAD,
  headRepo: "acme/shop", baseBranch: "main", url: "https://github.com/acme/shop/pull/12", ...over,
});
const run = (id: number, commit: string): FailedRun => ({
  id, name: "CI", branch: BRANCH, commit, event: "pull_request", url: `https://github.com/acme/shop/actions/runs/${id}`, createdAt: "2026-11-18T09:00:00Z",
});
const comment = (n: number, over: Partial<Comment> = {}): Comment => ({
  kind: "conversation", author: `user${n}`, body: `Comment ${n}.`, url: `u${n}`, createdAt: `2026-11-18T10:${String(n).padStart(2, "0")}:00Z`, ...over,
});

/** A fake GitHub that records what it was asked. */
function fake(options: { pr?: PullRequest; runs?: FailedRun[]; comments?: Comment[] } = {}) {
  const calls: string[] = [];
  const github: GitHubReader = {
    repositories: async () => [],
    installedRepositories: async () => ({ installations: 0, repositories: [] }),
    repositorySizeKb: async () => 0,
    issuesWithLabel: async () => [],
    pullRequest: async (o, r, n) => (calls.push(`pr ${o}/${r}#${n}`), options.pr ?? pr()),
    failedRuns: async (o, r, b) => (calls.push(`runs ${b}`), options.runs ?? []),
    failedJobs: async (o, r, id) => (calls.push(`jobs ${id}`), [{ name: "test", steps: ["Run node --test", "Report"], url: `https://github.com/acme/shop/actions/runs/${id}/job/9` }]),
    pullRequestComments: async (o, r, n) => (calls.push(`comments #${n}`), options.comments ?? []),
  };
  return { github, calls };
}

test("the failed jobs on the latest commit and the comments become the ticket; older runs are not read", async () => {
  const { github, calls } = fake({
    runs: [run(501, HEAD), run(400, "b".repeat(40))],
    comments: [comment(1), comment(2, { kind: "review", author: "ana", path: "src/a.js", line: 3, body: "Off by one?\r\nCheck the end." })],
  });
  const feedback = await readPrFeedback(github, repo, 12);
  assert.deepEqual(calls, ["pr acme/shop#12", `runs ${BRANCH}`, "jobs 501", "comments #12"]);
  assert.deepEqual(feedback.failures.map((f) => f.run.id), [501]);
  assert.equal(
    prFixTicket(feedback, repo),
    [
      "Fix for GitHub pull request acme/shop#12: Raise a",
      `DevCrew opened it from the branch ${BRANCH}, now at aaaaaaa. Its change is already on that branch: this ticket asks for a fix on top of it.`,
      "",
      "Failed CI checks on aaaaaaa:",
      '- CI / test: failed at "Run node --test", "Report" (https://github.com/acme/shop/actions/runs/501/job/9)',
      "(DevCrew reads which steps failed, not their logs: paste the lines that matter here before drafting the spec.)",
      "",
      "Comments on the pull request, oldest first:",
      "- user1: Comment 1.",
      "- ana on src/a.js:3: Off by one?\n  Check the end.",
    ].join("\n"),
  );
});

test("only DevCrew's own open pull requests in this repository, with something to fix", async () => {
  const refused = async (options: Parameters<typeof fake>[0], message: RegExp, asked: string[]) => {
    const { github, calls } = fake(options);
    await assert.rejects(readPrFeedback(github, repo, 12), (error: Error) => error instanceof PrFixError && message.test(error.message));
    assert.deepEqual(calls, asked, String(message));
  };
  await refused({ pr: pr({ headBranch: "feature/x" }) }, /not one of DevCrew's pull requests: its branch is "feature\/x"/, ["pr acme/shop#12"]);
  await refused({ pr: pr({ headRepo: "someone/shop" }) }, /comes from another repository \(someone\/shop\)/, ["pr acme/shop#12"]);
  await refused({ pr: pr({ headRepo: "" }) }, /a deleted fork/, ["pr acme/shop#12"]);
  await refused({ pr: pr({ state: "closed" }) }, /is closed; a fix goes into an open pull request/, ["pr acme/shop#12"]);
  // Failures on an older commit only, and no comment: nothing to fix on what the branch is now.
  await refused({ runs: [run(400, "b".repeat(40))] }, /no failed check on its latest commit \(aaaaaaa\) and no comment/, ["pr acme/shop#12", `runs ${BRANCH}`, "comments #12"]);
  // The repository name is compared as GitHub does, without case.
  const { github } = fake({ pr: pr({ headRepo: "Acme/Shop" }), comments: [comment(1)] });
  assert.equal((await readPrFeedback(github, repo, 12)).comments.length, 1);
});

test("the ticket keeps the most recent comments, cuts long ones, and never passes the ticket limit", async () => {
  const many = Array.from({ length: MAX_COMMENTS + 3 }, (_, i) => comment(i + 1));
  const ticket = prFixTicket({ pullRequest: pr(), failures: [], comments: many }, repo);
  assert.match(ticket, /Comments on the pull request, oldest first \(3 older left out\):/);
  assert.doesNotMatch(ticket, /- user3: /);
  assert.match(ticket, new RegExp(`- user${MAX_COMMENTS + 3}: `));
  assert.doesNotMatch(ticket, /Failed CI checks/, "no failure section without failures");

  const long = prFixTicket({ pullRequest: pr(), failures: [], comments: [comment(1, { body: "x".repeat(COMMENT_CHARS + 50) })] }, repo);
  assert.match(long, /x …\(cut\)$/);

  const huge = prFixTicket({ pullRequest: pr(), failures: [], comments: Array.from({ length: MAX_COMMENTS }, (_, i) => comment(i, { body: "y".repeat(COMMENT_CHARS) })) }, repo);
  assert.equal(huge.length, TICKET_CHARS);
  assert.match(huge, /\(The rest is on https:\/\/github\.com\/acme\/shop\/pull\/12\.\)$/);
});
