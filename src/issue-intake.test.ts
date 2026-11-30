import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { GitHubReader, Issue } from "./github.ts";
import { checkLabel, issuesForIntake, issueTicket, projectRepository, TICKET_CHARS } from "./issue-intake.ts";

const issue = (over: Partial<Issue> = {}): Issue => ({
  number: 12,
  title: "Contact form accepts a 10 MB message",
  body: "Steps: paste a huge text.\r\nExpected: a clear error.",
  labels: ["devcrew"],
  author: "client-ana",
  url: "https://github.com/acme/shop/issues/12",
  createdAt: "2026-11-18T09:00:00Z",
  updatedAt: "2026-11-18T09:00:00Z",
  ...over,
});
const repo = { owner: "acme", repo: "shop" };

test("an issue becomes ticket text: where it came from, its title and its body, as written", () => {
  assert.equal(
    issueTicket(issue(), repo),
    "GitHub issue acme/shop#12, opened by client-ana: Contact form accepts a 10 MB message\n\nSteps: paste a huge text.\nExpected: a clear error.",
  );
  assert.equal(issueTicket(issue({ body: "  " }), repo), "GitHub issue acme/shop#12, opened by client-ana: Contact form accepts a 10 MB message");
  // A long issue is cut to what the screen takes, and says where the rest is.
  const long = issueTicket(issue({ body: "x".repeat(10_000) }), repo);
  assert.equal(long.length, TICKET_CHARS);
  assert.match(long, /\(The issue is longer; the rest is at https:\/\/github\.com\/acme\/shop\/issues\/12\.\)$/);
});

test("labels are plain text only; anything else is refused before GitHub is asked", async () => {
  for (const ok of ["devcrew", "good first issue", "type:bug", "v3.0"]) assert.equal(checkLabel(ok), ok);
  for (const bad of ["", " devcrew", "a&b=c", "x".repeat(51), "dev\ncrew", "../x"]) assert.throws(() => checkLabel(bad), /not a label/, JSON.stringify(bad));
  const calls: string[] = [];
  const github: GitHubReader = {
    repositories: async () => [],
    installedRepositories: async () => ({ installations: 0, repositories: [] }),
    repositorySizeKb: async () => 0,
    issuesWithLabel: async (o, r, l) => (calls.push(`${o}/${r}?${l}`), [issue(), issue({ number: 13, title: "Second" })]),
    failedRuns: async () => [],
    pullRequestComments: async () => [],
    pullRequest: async () => {
      throw new Error("not used here");
    },
    failedJobs: async () => [],
  };
  await assert.rejects(issuesForIntake(github, repo, "a&b"), /not a label/);
  assert.deepEqual(calls, []);
  const found = await issuesForIntake(github, repo, "devcrew");
  assert.deepEqual(calls, ["acme/shop?devcrew"]);
  assert.deepEqual(found.map((f) => [f.number, f.ticket.split("\n")[0]]), [
    [12, "GitHub issue acme/shop#12, opened by client-ana: Contact form accepts a 10 MB message"],
    [13, "GitHub issue acme/shop#13, opened by client-ana: Second"],
  ]);
});

test("the repository comes from the project's GitHub origin; any other origin is refused", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-intake-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    await assert.rejects(projectRepository(dir), /no "origin" remote/);
    git("remote", "add", "origin", "git@github.com:AbdulrahmanAbdulqawi/yemeni-breeze.git");
    assert.deepEqual(await projectRepository(dir), { owner: "AbdulrahmanAbdulqawi", repo: "yemeni-breeze" });
    git("remote", "set-url", "origin", "https://gitlab.example/acme/shop.git");
    await assert.rejects(projectRepository(dir), /not a GitHub repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
