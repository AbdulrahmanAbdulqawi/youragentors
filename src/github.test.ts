// The read-only GitHub client against a fake GitHub on 127.0.0.1, with the
// real fetch: what it asks for, how it pages, what it returns, how it fails,
// and that it never sends anything but a GET or leaks the token.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseConfig, redactConfig } from "./config.ts";
import { createGitHubReader, GitHubError, MAX_BODY_CHARS, MAX_PAGES } from "./github.ts";

const TOKEN = "github_pat_test_0000000000000000000000ABCD";
const seen: { method: string; url: string; auth?: string; headers: IncomingMessage["headers"] }[] = [];
let answer: (url: URL) => { status?: number; body: unknown; headers?: Record<string, string> } = () => ({ body: [] });
const server = createServer((request, response) => {
  seen.push({ method: request.method!, url: request.url!, auth: request.headers.authorization, headers: request.headers });
  const a = answer(new URL(request.url!, "http://x"));
  response.writeHead(a.status ?? 200, { "Content-Type": "application/json", ...(a.headers ?? {}) });
  response.end(JSON.stringify(a.body));
});
let apiUrl = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const reader = (token: string | null = TOKEN) => createGitHubReader({ apiUrl, token: token ?? undefined });

const issue = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  body: `Body ${n}`,
  labels: [{ name: "devcrew" }],
  user: { login: "client" },
  html_url: `https://github.com/acme/shop/issues/${n}`,
  created_at: `2026-11-1${n}T10:00:00Z`,
  updated_at: `2026-11-1${n}T11:00:00Z`,
  ...over,
});

test("issues by label: one GET with the label, the token and GitHub's headers; pull requests are left out", async () => {
  seen.length = 0;
  answer = () => ({ body: [issue(1), issue(2, { pull_request: { url: "x" } }), issue(3, { body: "x".repeat(MAX_BODY_CHARS + 10) })] });
  const issues = await reader().issuesWithLabel("acme", "shop", "devcrew");
  assert.deepEqual(issues.map((i) => i.number), [1, 3]);
  assert.deepEqual(issues[0], {
    number: 1, title: "Issue 1", body: "Body 1", labels: ["devcrew"], author: "client",
    url: "https://github.com/acme/shop/issues/1", createdAt: "2026-11-11T10:00:00Z", updatedAt: "2026-11-11T11:00:00Z",
  });
  assert.ok(issues[1]!.body.length < MAX_BODY_CHARS + 60 && issues[1]!.body.endsWith(`(cut at ${MAX_BODY_CHARS} characters)`));
  assert.equal(seen.length, 1);
  const [req] = seen;
  assert.equal(req!.method, "GET");
  const url = new URL(req!.url, "http://x");
  assert.equal(url.pathname, "/repos/acme/shop/issues");
  assert.deepEqual(Object.fromEntries(url.searchParams), { labels: "devcrew", state: "open", sort: "created", direction: "asc", per_page: "50" });
  assert.equal(req!.auth, `Bearer ${TOKEN}`);
  assert.equal(req!.headers.accept, "application/vnd.github+json");
  assert.equal(req!.headers["x-github-api-version"], "2022-11-28");

  // Without a token: no Authorization header at all (public repositories).
  seen.length = 0;
  await reader(null).issuesWithLabel("acme", "shop", "devcrew");
  assert.equal(seen[0]!.auth, undefined);
});

test("lists follow GitHub's next links, on the same host only, up to MAX_PAGES", async () => {
  seen.length = 0;
  answer = (url) => {
    const page = Number(url.searchParams.get("page") ?? 1);
    const next = new URL(`${apiUrl}/repos/acme/shop/issues`);
    next.searchParams.set("page", String(page + 1));
    return { body: [issue(page)], headers: { Link: `<${next}>; rel="next", <${apiUrl}/x?page=99>; rel="last"` } };
  };
  const issues = await reader().issuesWithLabel("acme", "shop", "devcrew");
  assert.equal(issues.length, MAX_PAGES, "stops after MAX_PAGES pages");
  assert.equal(seen.length, MAX_PAGES);
  for (const r of seen) assert.equal(r.auth, `Bearer ${TOKEN}`);

  // A next link to another host is not followed, so the token never goes there.
  seen.length = 0;
  answer = () => ({ body: [issue(1)], headers: { Link: '<https://evil.example/steal?page=2>; rel="next"' } });
  assert.equal((await reader().issuesWithLabel("acme", "shop", "devcrew")).length, 1);
  assert.equal(seen.length, 1);
});

test("failed CI runs: the failure filter and the branch, and the fields a person needs", async () => {
  seen.length = 0;
  answer = () => ({
    body: {
      total_count: 1,
      workflow_runs: [{ id: 77, name: "CI", head_branch: "main", head_sha: "abc123", event: "push", html_url: "https://github.com/acme/shop/actions/runs/77", created_at: "2026-11-18T09:00:00Z", conclusion: "failure" }],
    },
  });
  const runs = await reader().failedRuns("acme", "shop", "main");
  assert.deepEqual(runs, [{ id: 77, name: "CI", branch: "main", commit: "abc123", event: "push", url: "https://github.com/acme/shop/actions/runs/77", createdAt: "2026-11-18T09:00:00Z" }]);
  const url = new URL(seen[0]!.url, "http://x");
  assert.equal(url.pathname, "/repos/acme/shop/actions/runs");
  assert.equal(url.searchParams.get("status"), "failure");
  assert.equal(url.searchParams.get("branch"), "main");
});

test("a pull request's comments: the conversation and the review comments, in time order", async () => {
  seen.length = 0;
  answer = (url) =>
    url.pathname.endsWith("/issues/9/comments")
      ? { body: [{ user: { login: "ana" }, body: "Please also handle empty names.", html_url: "u1", created_at: "2026-11-18T10:05:00Z" }] }
      : { body: [{ user: { login: "bo" }, body: "Off by one?", path: "src/a.js", line: 12, html_url: "u2", created_at: "2026-11-18T10:01:00Z" }] };
  const comments = await reader().pullRequestComments("acme", "shop", 9);
  assert.deepEqual(comments.map((c) => [c.kind, c.author, c.path, c.line]), [
    ["review", "bo", "src/a.js", 12],
    ["conversation", "ana", undefined, undefined],
  ]);
  assert.deepEqual(seen.map((r) => new URL(r.url, "http://x").pathname).sort(), ["/repos/acme/shop/issues/9/comments", "/repos/acme/shop/pulls/9/comments"]);
});

test("a pull request: its branch, commit and the repository the branch is in (item 4.3)", async () => {
  seen.length = 0;
  answer = () => ({
    body: {
      number: 12, title: "Raise a", state: "open", draft: true, user: { login: "abdul" }, html_url: "https://github.com/acme/shop/pull/12",
      head: { ref: "devcrew/raise-a-20261118-0900", sha: "abc123", repo: { full_name: "acme/shop" } }, base: { ref: "main" },
    },
  });
  assert.deepEqual(await reader().pullRequest("acme", "shop", 12), {
    number: 12, title: "Raise a", state: "open", draft: true, author: "abdul", headBranch: "devcrew/raise-a-20261118-0900",
    headCommit: "abc123", headRepo: "acme/shop", baseBranch: "main", url: "https://github.com/acme/shop/pull/12",
  });
  assert.equal(new URL(seen[0]!.url, "http://x").pathname, "/repos/acme/shop/pulls/12");
  assert.equal(seen[0]!.auth, `Bearer ${TOKEN}`);
  // A fork that was deleted has no head repository: an empty name, which item 4.3 refuses.
  answer = () => ({ body: { number: 13, head: { ref: "devcrew/x", sha: "s", repo: null }, base: { ref: "main" } } });
  assert.equal((await reader().pullRequest("acme", "shop", 13)).headRepo, "");
});

test("a CI run's failed jobs: only the failed ones, each with its failed steps", async () => {
  seen.length = 0;
  answer = () => ({
    body: {
      total_count: 3,
      jobs: [
        { name: "lint", conclusion: "success", html_url: "j1", steps: [{ name: "Run lint", conclusion: "success" }] },
        { name: "test", conclusion: "failure", html_url: "j2", steps: [{ name: "Set up", conclusion: "success" }, { name: "Run node --test", conclusion: "failure" }] },
        { name: "build", conclusion: "failure", html_url: "j3" },
      ],
    },
  });
  assert.deepEqual(await reader().failedJobs("acme", "shop", 501), [
    { name: "test", steps: ["Run node --test"], url: "j2" },
    { name: "build", steps: [], url: "j3" },
  ]);
  const url = new URL(seen[0]!.url, "http://x");
  assert.equal(url.pathname, "/repos/acme/shop/actions/runs/501/jobs");
  assert.equal(url.searchParams.get("filter"), "latest");
});

test("failures say what to do, never carry the token, and bad names are refused before any request", async () => {
  for (const [status, headers, message] of [
    [401, {}, /the token was refused: check DEVCREW_GITHUB_TOKEN/],
    [403, { "x-ratelimit-remaining": "0" }, /rate limit is used up/],
    [404, {}, /not found or not allowed: the token may not have read access/],
    [500, {}, /GitHub answered 500/],
  ] as const) {
    answer = () => ({ status, body: { message: `bad ${TOKEN}` }, headers: headers as Record<string, string> });
    const error = await reader().issuesWithLabel("acme", "shop", "devcrew").then(() => undefined, (e: Error) => e);
    assert.ok(error instanceof GitHubError, String(status));
    assert.match(error.message, message);
    assert.doesNotMatch(error.message, new RegExp(TOKEN), "the token is never in a message");
    assert.equal(error.status, status);
  }
  answer = () => ({ status: 404, body: {} });
  await assert.rejects(reader(null).failedRuns("acme", "private-repo"), /set DEVCREW_GITHUB_TOKEN for a private repository/);

  seen.length = 0;
  for (const [owner, repo] of [["acme", "../../user"], ["acme/x", "shop"], ["", "shop"], ["acme", "shop?x=1"]]) {
    await assert.rejects(reader().issuesWithLabel(owner!, repo!, "devcrew"), GitHubError);
  }
  await assert.rejects(reader().pullRequestComments("acme", "shop", 0), /not a pull request number/);
  await assert.rejects(reader().pullRequest("acme", "shop", 1.5), /not a pull request number/);
  await assert.rejects(reader().pullRequest("acme/x", "shop", 1), GitHubError);
  await assert.rejects(reader().failedJobs("acme", "shop", -1), /not a CI run number/);
  await assert.rejects(reader().issuesWithLabel("acme", "shop", " "), /A label is/);
  assert.equal(seen.length, 0, "nothing was sent");

  // Unreachable: a clear message, still without the token.
  const down = createGitHubReader({ apiUrl: "http://127.0.0.1:1", token: TOKEN });
  const error = await down.failedRuns("acme", "shop").then(() => undefined, (e: Error) => e);
  assert.match(error!.message, /GitHub could not be reached/);
  assert.doesNotMatch(error!.message, new RegExp(TOKEN));
});

test("the client only reads: every request is a GET, and its source can make no other kind", async () => {
  // Every request the tests above made.
  assert.ok(seen.every((r) => r.method === "GET"));
  const source = readFileSync(path.join(import.meta.dirname, "github.ts"), "utf8");
  assert.doesNotMatch(source, /\b(POST|PUT|PATCH|DELETE)\b/, "no write method appears in the client");
  assert.equal(source.match(/doFetch\(/g)?.length, 1, "one place sends requests");
  assert.match(source, /method: "GET"/);
});

test("the token comes from config and is masked when the config is printed", () => {
  const config = parseConfig({ DATABASE_URL: "postgres://x", DEVCREW_AUTH: "subscription", DEVCREW_GITHUB_TOKEN: TOKEN });
  assert.equal(config.github.token, TOKEN);
  assert.equal(config.github.apiUrl, "https://api.github.com");
  const printed = JSON.stringify(redactConfig(config));
  assert.doesNotMatch(printed, new RegExp(TOKEN));
  assert.match(printed, /…ABCD/);
  const none = parseConfig({ DATABASE_URL: "postgres://x", DEVCREW_AUTH: "subscription", DEVCREW_GITHUB_API: "http://127.0.0.1:9/" });
  assert.deepEqual(none.github, { apiUrl: "http://127.0.0.1:9", token: undefined, prToken: undefined });
});
