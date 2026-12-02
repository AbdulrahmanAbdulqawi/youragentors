// A person's own GitHub (decision D19, item G7): everything a person does on GitHub through the screen (their
// repository list, copying, Refresh, reading issues, and a draft pull request after their typed yes) is sent with their
// own token, never with DEVCREW_GITHUB_TOKEN, which the owner's work still uses. Against a stand-in GitHub on a local
// port that keeps every request's Authorization, and a local bare repository standing in for the pushed-to GitHub.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { runProgram, type Runner } from "./open-pr.ts";
import { createApp } from "./web.ts";

// Made-up values: nothing here is a real secret.
const ownerToken = "github_pat_OWNERFAKE00000000000000000001";
const clientId = "Iv23liGITHUBclient";
const clientSecret = "person-github-secret-000000000000000fake";
const site = "https://app.example.test";
const password = "correct horse battery";
const alpha = { id: 5001, login: "alpha-person", name: "Alpha" };
const beta = { id: 5002, login: "beta-person", name: "Beta" };

// ---- "GitHub": its API, and bare repositories standing in for its git ------------------------------------------

const dir = mkdtempSync(path.join(tmpdir(), "devcrew-person-github-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
const reposDir = path.join(dir, "repos");
mkdirSync(reposDir);

/** A bare repository for owner/repo, as GitHub would hold it, with a first commit on main. */
function onGitHub(fullName: string): string {
  const bare = path.join(dir, "github", `${fullName}.git`);
  mkdirSync(path.dirname(bare), { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const work = mkdtempSync(path.join(dir, "seed-"));
  git(work, "init", "-q", "-b", "main");
  writeFileSync(path.join(work, "a.js"), "const a = 1;\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", bare, "main");
  return bare;
}
const github = new Map<string, string>([
  ["alpha-person/a-proj", onGitHub("alpha-person/a-proj")],
  ["alpha-person/a-new", onGitHub("alpha-person/a-new")],
  ["acme/shop", onGitHub("acme/shop")],
  ["acme/shop2", onGitHub("acme/shop2")],
]);
const urlOf = (fullName: string) => `https://github.com/${fullName}.git`;

/** A copy as copyFromGitHub leaves it: a clone in DevCrew's repos folder, its origin on GitHub. */
function copyOf(fullName: string, name: string): string {
  const root = path.join(reposDir, name);
  git(dir, "clone", "-q", github.get(fullName)!, root);
  git(root, "remote", "set-url", "origin", urlOf(fullName));
  return root;
}

interface Seen {
  method: string;
  path: string;
  auth: string;
}
const seen: Seen[] = [];
const codes = new Map<string, { challenge: string; user: typeof alpha }>();
const issued = new Map<string, typeof alpha>();
const tokenOf = new Map<number, string>();
let githubUrl = "";
let githubServer: Server;

function standIn(request: IncomingMessage, response: import("node:http").ServerResponse): void {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const url = new URL(request.url ?? "/", githubUrl);
    const auth = String(request.headers.authorization ?? "");
    seen.push({ method: request.method ?? "", path: url.pathname, auth });
    const reply = (status: number, data?: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(data === undefined ? "" : JSON.stringify(data));
    };
    const user = issued.get(auth.replace(/^Bearer /, ""));
    const owner = auth === `Bearer ${ownerToken}`;
    if (request.method === "POST" && url.pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(body);
      const code = codes.get(form.get("code") ?? "");
      if (!code || code.challenge !== createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")) return reply(200, { error: "bad_verification_code" });
      const access = `ghu_PERSON${code.user.id}x${issued.size}`;
      issued.set(access, code.user);
      tokenOf.set(code.user.id, access);
      return reply(200, { access_token: access, expires_in: 28800, refresh_token: `ghr_PERSON${code.user.id}x${issued.size}`, refresh_token_expires_in: 15897600, token_type: "bearer" });
    }
    if (url.pathname === "/user") return user ? reply(200, user) : reply(401, {});
    // A person's installations: Alpha installed the App on one repository; Beta has not installed it.
    if (url.pathname === "/user/installations") return user ? reply(200, { total_count: user.id === alpha.id ? 1 : 0, installations: user.id === alpha.id ? [{ id: 77 }] : [] }) : reply(401, {});
    if (url.pathname === "/user/installations/77/repositories") {
      return user?.id === alpha.id ? reply(200, { total_count: 1, repositories: [{ full_name: "alpha-person/a-proj", private: true, default_branch: "main" }] }) : reply(404, {});
    }
    // The owner's token sees their own repositories.
    if (url.pathname === "/user/repos") return owner ? reply(200, [{ full_name: "acme/shop", private: true, default_branch: "main" }]) : reply(401, {});
    const repo = /^\/repos\/([\w.-]+)\/([\w.-]+)(\/.*)?$/.exec(url.pathname);
    if (repo && (user || owner)) {
      const fullName = `${repo[1]}/${repo[2]}`;
      if (!repo[3]) return reply(200, { full_name: fullName, size: fullName.endsWith("/huge") ? 400 * 1024 : 120, permissions: { push: true } });
      if (repo[3] === "/issues") return reply(200, []);
      if (repo[3] === "/pulls" && request.method === "POST") return reply(201, { number: 1, html_url: `https://github.com/${fullName}/pull/1` });
    }
    reply(404, { message: "Not Found" });
  });
}

/** git, with "GitHub" addresses sent to the bare repositories; every call's arguments kept. */
const gitCalls: string[][] = [];
const runner: Runner = async (program, args, opts) => {
  gitCalls.push(args);
  return runProgram(program, args.map((a) => [...github].find(([name]) => a === urlOf(name))?.[1] ?? a), opts);
};

// ---- The screen's data -------------------------------------------------------------------------------------------

const owners = new Map<string, string>([["a-proj", "github:5001"]]);
const repos = new Map<string, string>([["shop", copyOf("acme/shop", "shop")], ["a-proj", copyOf("alpha-person/a-proj", "a-proj")]]);
const people = new Map<number, Record<string, unknown>>();
const db = {
  query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes("SELECT name, owner FROM project_owners")) return { rows: [...owners].map(([name, owner]) => ({ name, owner })) };
    if (sql.includes("INSERT INTO project_owners (name, owner) SELECT unnest")) return { rows: [] };
    if (sql.includes("INSERT INTO project_owners (name, owner)")) {
      const [name, key] = params as [string, string];
      if (!owners.has(name)) owners.set(name, repos.has(name) ? "owner" : key);
      return { rows: [] };
    }
    if (sql.includes("SELECT owner FROM project_owners WHERE name = $1")) return { rows: owners.has(String(params[0])) ? [{ owner: owners.get(String(params[0])) }] : [] };
    if (sql.includes("FROM project_owners po")) return { rows: [] };
    if (sql.includes("FROM repos WHERE name = $1")) {
      const root = repos.get(String(params[0]));
      return { rowCount: root ? 1 : 0, rows: root ? [{ name: params[0], root }] : [] };
    }
    if (sql.trim() === "SELECT name FROM repos") return { rows: [...repos.keys()].map((name) => ({ name })) };
    // The owner's header reads the month's spend.
    if (sql.includes("AS spent FROM runs")) return { rows: [{ spent: "0" }] };
    // Indexing a copy reads its counts back once its chunks are written.
    if (sql.includes("RETURNING file_count, chunk_count")) return { rowCount: 1, rows: [{ file_count: 1, chunk_count: 1 }] };
    if (sql.includes("INSERT INTO people")) {
      const [id, login, name, access, accessAt, refresh, refreshAt] = params;
      people.set(Number(id), { blocked: false, login, name, access_token_sealed: access, access_expires_at: accessAt, refresh_token_sealed: refresh, refresh_expires_at: refreshAt, needs_sign_in: false });
      return { rows: [] };
    }
    const person = people.get(Number(params[0]));
    if (sql.includes("SELECT blocked FROM people")) return { rows: person ? [{ blocked: person.blocked }] : [] };
    if (sql.includes("SELECT access_token_sealed")) return { rows: person && !person.needs_sign_in && person.access_token_sealed ? [person] : [] };
    if (sql.includes("SET access_token_sealed = NULL")) {
      if (person) Object.assign(person, { access_token_sealed: null, refresh_token_sealed: null, needs_sign_in: true });
      return { rows: [], rowCount: 1 };
    }
    return { rowCount: 0, rows: [] };
  },
  // Indexing a copy writes its chunks in one transaction.
  connect: async () => ({ query: (sql: string, params?: unknown[]) => db.query(sql, params), release: () => {} }),
} as unknown as Db;

// The person's ready proposal on a-proj: a.js raised to 2, built on main.
const proposalsDir = path.join(dir, "proposals");
const aRoot = repos.get("a-proj")!;
const aBase = git(aRoot, "rev-parse", "HEAD").trim();
writeFileSync(path.join(aRoot, "a.js"), "const a = 2;\n");
const patch = git(aRoot, "diff", "--no-color");
git(aRoot, "checkout", "-q", "--", "a.js");
const proposalId = `a-proj-${aBase.slice(0, 7)}-2026-11-30T12-00-00-000Z`;
mkdirSync(path.join(proposalsDir, proposalId), { recursive: true });
writeFileSync(
  path.join(proposalsDir, proposalId, "result.json"),
  JSON.stringify({ status: "ready", headline: "Ready.", goal: "Raise a to 2.", repoRoot: aRoot, base: "main", baseCommit: aBase, edits: { files: ["a.js"] } }),
);
writeFileSync(path.join(proposalsDir, proposalId, "spec.json"), JSON.stringify({ goal: "Raise a to 2.", forYou: [] }));
writeFileSync(path.join(proposalsDir, proposalId, "handoff.md"), "# Handoff\n\nRaised a.\n");
writeFileSync(path.join(proposalsDir, proposalId, "review.md"), "# Review\n\nNothing.\n");
writeFileSync(path.join(proposalsDir, proposalId, "change.patch"), patch);

/** The copies and refreshes asked for, with the token each was given. */
const copies: { owner: string; repo: string; token?: string }[] = [];
const refreshed: { root: string; token?: string }[] = [];
/** While set, a Refresh waits for it: a job held running (G8). */
let hold: Promise<void> | undefined;

let screen: Server;
before(async () => {
  githubServer = createServer(standIn);
  await new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", resolve));
  githubUrl = `http://127.0.0.1:${(githubServer.address() as AddressInfo).port}`;
  const handle = createApp(
    {
      db,
      config: parseConfig({
        DATABASE_URL: "postgres://unused",
        DEVCREW_AUTH: "subscription",
        DEVCREW_WEB_PUBLIC_URL: site,
        DEVCREW_WEB_PASSWORD: password,
        DEVCREW_GITHUB_TOKEN: ownerToken,
        DEVCREW_GITHUB_API: githubUrl,
        DEVCREW_GITHUB_APP_CLIENT_ID: clientId,
        DEVCREW_GITHUB_APP_CLIENT_SECRET: clientSecret,
        DEVCREW_GITHUB_APP_SLUG: "your-agentors-test",
        DEVCREW_TOKEN_KEY: Buffer.alloc(32, 4).toString("base64"),
        DEVCREW_REPOS_DIR: reposDir,
        DEVCREW_PROJECTS_ROOT: reposDir,
      }),
      callModel: async () => {
        throw new Error("no model call in these tests");
      },
      // Indexing a copy embeds its chunks: zeros will do.
      loadEmbedder: async () => (async (texts: string[]) => texts.map(() => new Array(384).fill(0))) as Embedder,
      // After an index, the rules reader (the project's way, W4): not what these tests are about.
      readConventions: async () => ({ status: "not read", why: "not in these tests.", costUsd: 0, reading: null }),
      staticDir: path.join(import.meta.dirname, "..", "web"),
      envFile: path.join(dir, ".env"),
      proposalsDir,
      jobsDir: path.join(dir, "jobs"),
      lessonsDir: path.join(dir, "lessons"),
      practiceCopies: path.join(dir, "practice"),
      openPrRunner: runner,
      prBranches: { dir: path.join(dir, "pr-branches") },
      copyFromGitHub: async (args) => {
        copies.push({ owner: args.owner, repo: args.repo, ...(args.token ? { token: args.token } : {}) });
        const root = copyOf(`${args.owner}/${args.repo}`, args.name);
        repos.set(args.name, root);
        return root;
      },
      updateCopy: async (args) => {
        refreshed.push({ root: args.root, ...(args.token ? { token: args.token } : {}) });
        if (hold) await hold;
        return true;
      },
      gitHubSignIn: { webUrl: githubUrl, apiUrl: githubUrl },
    },
    ["app.example.test"],
    [site],
  );
  screen = createServer((request, response) => void handle(request, response));
  await new Promise<void>((resolve) => screen.listen(0, "127.0.0.1", resolve));
});

after(() => {
  screen.close();
  githubServer.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  headers: IncomingMessage["headers"];
  text: string;
}
function send(method: string, pathname: string, cookie: string | undefined, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const text = method === "POST" ? JSON.stringify(body ?? {}) : undefined;
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: (screen.address() as AddressInfo).port,
        path: pathname,
        method,
        headers: { Host: "app.example.test", ...(cookie ? { Cookie: cookie } : {}), ...(text ? { Origin: site, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}) },
      },
      (response) => {
        let answer = "";
        response.on("data", (chunk) => (answer += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text: answer }));
      },
    );
    request.on("error", reject);
    request.end(text);
  });
}
const sessionOf = (answer: Answer) => ((answer.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith("devcrew_session="))!.split(";")[0]!;
async function signIn(user: typeof alpha): Promise<string> {
  const started = await send("GET", "/auth/github", undefined);
  const authorize = new URL(String(started.headers.location));
  const code = `code-${user.id}-${codes.size}`;
  codes.set(code, { challenge: authorize.searchParams.get("code_challenge")!, user });
  const back = await send("GET", `/auth/github/callback?code=${code}&state=${authorize.searchParams.get("state")}`, ((started.headers["set-cookie"] as string[])[0] ?? "").split(";")[0]);
  return sessionOf(back);
}
/** Starts a job and waits for it to end; returns the finished job. */
async function job(cookie: string, pathname: string, body: unknown): Promise<Record<string, unknown>> {
  const started = await send("POST", pathname, cookie, body);
  assert.equal(started.status, 200, `${pathname}: ${started.text}`);
  const id = JSON.parse(started.text).id;
  for (let i = 0; i < 600; i++) {
    const now = JSON.parse((await send("GET", `/api/jobs/${id}`, cookie)).text);
    if (now.state !== "running") return now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${pathname}: the job was still running`);
}
/** The requests GitHub got since `from`, and whose token each carried. */
const since = (from: number) => seen.slice(from).filter((r) => r.auth !== "" && !r.path.startsWith("/login/"));

let owner = "";
let a = "";
let b = "";

test("a person's repository list is what they gave the App, with their own token; without an installation, where to install it", async () => {
  owner = sessionOf(await send("POST", "/api/sign-in", undefined, { password }));
  a = await signIn(alpha);
  b = await signIn(beta);
  const from = seen.length;
  assert.deepEqual(JSON.parse((await send("GET", "/api/projects/github", a)).text), {
    repositories: [{ fullName: "alpha-person/a-proj", private: true, defaultBranch: "main" }],
  });
  assert.deepEqual(JSON.parse((await send("GET", "/api/projects/github", b)).text), {
    repositories: [],
    install: "https://github.com/apps/your-agentors-test/installations/new",
  });
  for (const r of since(from)) assert.notEqual(r.auth, `Bearer ${ownerToken}`, `${r.path} was sent with the owner's token`);
  assert.ok(since(from).some((r) => r.path === "/user/installations/77/repositories" && r.auth === `Bearer ${tokenOf.get(alpha.id)}`));

  // The owner's list is still the owner's token's.
  const ownerFrom = seen.length;
  assert.deepEqual(JSON.parse((await send("GET", "/api/projects/github", owner)).text).repositories.map((r: { fullName: string }) => r.fullName), ["acme/shop"]);
  assert.deepEqual(since(ownerFrom).map((r) => `${r.path} ${r.auth}`), [`/user/repos Bearer ${ownerToken}`]);
});

test("copying and Refresh use the person's own token, and the owner's still use DEVCREW_GITHUB_TOKEN", async () => {
  const copied = await job(a, "/api/projects/github", { repository: "alpha-person/a-new" });
  assert.equal(copied.state, "done", String(copied.message));
  assert.equal(copied.message, "The project is ready. Rules not read: not in these tests.", "the finished copy's message is whole (no Promise in it), with the rules reader's sentence last (W4)");
  assert.deepEqual(copies.at(-1), { owner: "alpha-person", repo: "a-new", token: tokenOf.get(alpha.id) });
  assert.equal(owners.get("a-new"), "github:5001", "the copy is the person's");
  await job(a, "/api/projects/a-new/refresh", {});
  assert.deepEqual(refreshed.at(-1), { root: repos.get("a-new"), token: tokenOf.get(alpha.id) });

  await job(owner, "/api/projects/github", { repository: "acme/shop2" });
  assert.equal(copies.at(-1)!.token, ownerToken);
  await job(owner, "/api/projects/shop/refresh", {});
  assert.deepEqual(refreshed.at(-1), { root: repos.get("shop"), token: ownerToken });

  // A person's limits (G-D5): nothing over 300 MB, and at most 3 projects.
  const huge = await send("POST", "/api/projects/github", a, { repository: "alpha-person/huge" });
  assert.equal(huge.status, 409);
  assert.match(JSON.parse(huge.text).error, /is 400 MB on GitHub; a person can copy up to 300 MB here/);
  owners.set("a-third", "github:5001");
  repos.set("a-third", repos.get("a-proj")!);
  const fourth = await send("POST", "/api/projects/github", a, { repository: "alpha-person/a-proj", name: "a-fourth" });
  assert.equal(fourth.status, 409);
  assert.match(JSON.parse(fourth.text).error, /You have 3 projects; one person can have at most 3 here/);
  repos.delete("a-third");
});

test("a person's issues and draft pull request go to GitHub with their own token, pushed with it too, never the owner's", async () => {
  const token = tokenOf.get(alpha.id)!;
  const from = seen.length;
  const issues = await send("GET", "/api/projects/a-proj/issues?label=devcrew", a);
  assert.equal(issues.status, 200, issues.text);
  assert.ok(since(from).some((r) => r.path === "/repos/alpha-person/a-proj/issues" && r.auth === `Bearer ${token}`));

  const plan = await send("GET", `/api/proposals/${proposalId}/pr`, a);
  assert.equal(plan.status, 200, plan.text);
  const gitFrom = gitCalls.length;
  const opened = await job(a, `/api/proposals/${proposalId}/pr`, { confirm: "yes" });
  assert.equal(opened.state, "done", String(opened.message));
  assert.equal(opened.prUrl, "https://github.com/alpha-person/a-proj/pull/1");
  const prRequests = since(from).filter((r) => r.path.startsWith("/repos/alpha-person/a-proj"));
  assert.ok(prRequests.some((r) => r.method === "POST" && r.path === "/repos/alpha-person/a-proj/pulls"), "the draft was opened");
  for (const r of since(from)) assert.equal(r.auth, `Bearer ${token}`, `${r.method} ${r.path} carried the person's own token`);
  // The push: git's header for github.com carries the person's token, never the owner's.
  const pushes = gitCalls.slice(gitFrom).filter((args) => args.includes("push") || args.includes("ls-remote"));
  assert.ok(pushes.length >= 1, "the branch was pushed");
  const header = Buffer.from(`x-access-token:${token}`).toString("base64");
  for (const args of pushes) {
    assert.ok(args.some((arg) => arg.includes(header)), "git was given the person's token as a header");
    assert.ok(!args.join(" ").includes(Buffer.from(`x-access-token:${ownerToken}`).toString("base64")), "never the owner's");
  }
  assert.ok(git(github.get("alpha-person/a-proj")!, "branch", "--list", "devcrew/*").trim(), "a new devcrew/* branch is on GitHub");
});

test("one job at a time: a person waiting is never told whose job runs, and the owner sees everything that runs (G8)", async () => {
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  try {
    const started = await send("POST", "/api/projects/a-proj/refresh", a, {});
    assert.equal(started.status, 200, started.text);
    const id = JSON.parse(started.text).id;

    // Another person: refused, with words that name no project, kind or person.
    const waiting = await send("POST", "/api/projects/github", b, { repository: "alpha-person/a-new", name: "b-copy" });
    assert.equal(waiting.status, 409);
    const words = JSON.parse(waiting.text).error as string;
    assert.equal(words, "Another job is running on this screen. Try again when it has finished.");
    for (const secret of ["a-proj", "refresh", "alpha", "5001"]) assert.ok(!words.toLowerCase().includes(secret), `"${secret}" was said`);
    // Their header: a job runs, not whose.
    const theirs = JSON.parse((await send("GET", "/api/status", b)).text);
    assert.equal(theirs.job, null);
    assert.equal(theirs.busy, true);
    assert.equal(theirs.othersJob, undefined);
    assert.equal((await send("GET", `/api/jobs/${id}`, b)).status, 404);

    // The one whose job it is, and the owner, are told what runs.
    const own = await send("POST", "/api/projects/a-proj/refresh", a, {});
    assert.match(JSON.parse(own.text).error, /DevCrew is busy \(refresh of a-proj\)/);
    assert.equal(JSON.parse((await send("GET", "/api/status", a)).text).job.id, id);
    const ownerWaits = await send("POST", "/api/projects/shop/refresh", owner, {});
    assert.equal(ownerWaits.status, 409);
    assert.match(JSON.parse(ownerWaits.text).error, /DevCrew is busy \(refresh of a-proj\)/);
    const ownerSees = JSON.parse((await send("GET", "/api/status", owner)).text);
    assert.deepEqual({ job: ownerSees.job, busy: ownerSees.busy, kind: ownerSees.othersJob.kind, project: ownerSees.othersJob.project }, { job: null, busy: true, kind: "refresh", project: "a-proj" });
  } finally {
    release();
    hold = undefined;
  }
  // Once it has finished, the screen is free for anyone.
  for (let i = 0; i < 600 && JSON.parse((await send("GET", "/api/status", b)).text).busy; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(JSON.parse((await send("GET", "/api/status", b)).text).busy, false);
});

test("a person whose GitHub is forgotten is asked to sign in again, and is never given the owner's token instead", async () => {
  const forgot = await send("POST", "/api/forget-github", a, {});
  assert.equal(forgot.status, 200);
  const again = await signIn(alpha);
  people.get(alpha.id)!.access_token_sealed = null;
  people.get(alpha.id)!.needs_sign_in = true;
  const from = seen.length;
  const list = await send("GET", "/api/projects/github", again);
  assert.equal(list.status, 403, "said where they pressed: a 401 would make the page reload into the same view");
  assert.match(JSON.parse(list.text).error, /Sign in with GitHub again/);
  assert.deepEqual(since(from), [], "GitHub was not asked anything, with anyone's token");
});

test("the project's way (W6): a person sees and decides only on their own project's rules; another's answers 404", async () => {
  // Fresh sessions: earlier tests sign people out and forget them.
  const a = await signIn(alpha);
  const b = await signIn(beta);
  const owner = sessionOf(await send("POST", "/api/sign-in", undefined, { password }));
  // Their own project: its way, empty here because this stand-in database never measured it.
  const own = await send("GET", "/api/projects/a-proj/way", a);
  assert.equal(own.status, 200, own.text);
  assert.deepEqual(JSON.parse(own.text).toCheck, []);
  // Another person's project, and the owner's, answer as if they did not exist, before anything is read or decided.
  for (const [who, name] of [[b, "a-proj"], [a, "shop"], [owner, "a-proj"]] as const) {
    assert.equal((await send("GET", `/api/projects/${name}/way`, who)).status, 404);
    assert.equal((await send("POST", `/api/projects/${name}/way/decide`, who, { key: "habit:typescript:indentation:2 spaces", decision: "approved" })).status, 404);
    assert.equal((await send("POST", `/api/projects/${name}/way/approve-group`, who, { group: "formatting" })).status, 404);
  }
  // On their own project, a bad request is refused in plain words; an unknown rule is a 404 that says to reload.
  assert.equal((await send("POST", "/api/projects/a-proj/way/decide", a, { key: "habit:x", decision: "maybe" })).status, 400);
  assert.equal((await send("POST", "/api/projects/a-proj/way/approve-group", a, { group: "everything" })).status, 400);
  const unknown = await send("POST", "/api/projects/a-proj/way/decide", a, { key: "habit:typescript:indentation:2 spaces", decision: "approved" });
  assert.equal(unknown.status, 404);
  assert.match(JSON.parse(unknown.text).error, /no longer suggested here/);
});
