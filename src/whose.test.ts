// What is whose (decision D19, item G5), through the screen's real server: the owner and two people who signed in with
// GitHub. Each list holds only one's own; another person's project, job, proposal, review, question or lesson answers
// 404, as if it did not exist; the owner's own routes answer 403 to a person; GitHub work waits for a person's own
// token (G7). Everything from before sign-in with GitHub is the owner's.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { newLesson } from "./lesson.ts";
import { claimProject, OWNER, ProjectTaken } from "./people.ts";
import { createApp } from "./web.ts";

// Made-up App values: nothing here is a real secret.
const clientId = "Iv23liWHOSEclient";
const clientSecret = "whose-client-secret-000000000000000fake";
const site = "https://app.example.test";
const password = "correct horse battery";
const alpha = { id: 5001, login: "alpha-person", name: "Alpha" };
const beta = { id: 5002, login: "beta-person", name: "Beta" };

// ---- A stand-in GitHub, enough to sign two people in -------------------------------------------------------------

const codes = new Map<string, { challenge: string; user: typeof alpha }>();
const issued = new Map<string, typeof alpha>();
let githubServer: Server;
let githubUrl = "";

function standInGitHub(request: IncomingMessage, response: import("node:http").ServerResponse): void {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const url = new URL(request.url ?? "/", githubUrl);
    const reply = (status: number, data?: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(data === undefined ? "" : JSON.stringify(data));
    };
    if (request.method === "POST" && url.pathname === "/login/oauth/access_token") {
      const form = new URLSearchParams(body);
      const code = codes.get(form.get("code") ?? "");
      if (!code || code.challenge !== createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")) return reply(200, { error: "bad_verification_code" });
      const access = `ghu_WHOSE${code.user.id}${issued.size}`;
      issued.set(access, code.user);
      return reply(200, { access_token: access, expires_in: 28800, refresh_token: `ghr_WHOSE${code.user.id}${issued.size}`, refresh_token_expires_in: 15897600, token_type: "bearer" });
    }
    if (request.method === "GET" && url.pathname === "/user") {
      const user = issued.get((request.headers.authorization ?? "").replace(/^Bearer /, ""));
      return user ? reply(200, user) : reply(401, { message: "Bad credentials" });
    }
    reply(404, { message: "Not Found" });
  });
}

// ---- The screen's data: the owner's project from before, and one project for each person ------------------------

const dir = mkdtempSync(path.join(tmpdir(), "devcrew-whose-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
const repo = path.join(dir, "repo");
mkdirSync(repo);
git("init", "-q", "-b", "main");
writeFileSync(path.join(repo, "a.js"), "const a = 1;\n");
git("add", "-A");
git("commit", "-q", "-m", "base");

/** Whose each project name is: shop has no claim, so it is the owner's, as everything from before D19. */
const owners = new Map<string, string>([
  ["a-proj", "github:5001"],
  ["b-proj", "github:5002"],
]);
const repos = ["shop", "a-proj", "b-proj"].map((name) => ({ name, root: repo, commit_sha: null, file_count: 1, indexed_at: new Date(0), test_image: null, test_command: null, detected_tests: null, reviews: "1" }));
const reviews = [
  { id: "101", repo: "shop" },
  { id: "102", repo: "a-proj" },
  { id: "103", repo: "b-proj" },
].map((r) => ({ ...r, kind: "review", started_at: new Date(0), duration_ms: 1, cost_usd: "0.1", ok: true, detail: { repoRoot: repo, headCommit: "HEAD", reviewers: [], review: { issues: [] } } }));

const db = {
  query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes("SELECT name, owner FROM project_owners")) return { rows: [...owners].map(([name, owner]) => ({ name, owner })) };
    if (sql.includes("INSERT INTO project_owners (name, owner) SELECT unnest")) {
      for (const name of params[0] as string[]) if (!owners.has(name)) owners.set(name, "owner");
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO project_owners (name, owner)")) {
      // claimProject: a name already used without a claim is the owner's.
      const [name, key] = params as [string, string];
      if (!owners.has(name)) owners.set(name, repos.some((r) => r.name === name) || reviews.some((r) => r.repo === name) ? "owner" : key);
      return { rows: [] };
    }
    if (sql.includes("SELECT owner FROM project_owners WHERE name = $1")) {
      const owner = owners.get(String(params[0]));
      return { rows: owner ? [{ owner }] : [] };
    }
    if (sql.includes("FROM project_owners po")) {
      const owner = owners.get(String(params[0]));
      return { rows: owner ? [{ owner, trusted: false, blocked: false }] : [] };
    }
    if (sql.includes("FROM repos WHERE name = $1")) {
      const found = repos.find((r) => r.name === params[0]);
      return { rowCount: found ? 1 : 0, rows: found ? [{ name: found.name, root: found.root }] : [] };
    }
    if (sql.includes("FROM repos r ORDER BY") || sql.includes("SELECT name, root FROM repos ORDER BY name")) return { rowCount: repos.length, rows: repos };
    if (sql.includes("FROM runs WHERE kind = 'review' AND (repo IS NULL OR NOT (repo = ANY($1)))")) {
      return { rows: reviews.filter((r) => !(params[0] as string[]).includes(r.repo)) };
    }
    if (sql.includes("FROM runs WHERE kind = 'review' AND repo = ANY($1)")) return { rows: reviews.filter((r) => (params[0] as string[]).includes(r.repo)) };
    if (sql.includes("FROM runs WHERE id = $1 AND kind = 'review'")) {
      const found = reviews.find((r) => r.id === params[0]);
      return { rowCount: found ? 1 : 0, rows: found ? [found] : [] };
    }
    if (sql.includes("WHERE a.kind = 'ask' AND a.repo = $1")) return { rows: [{ started_at: new Date(0), cost_usd: "0.01", question: `About ${params[0]}?`, outcome: "answered", answer: "Yes.", plain: null, plain_cost: null }] };
    if (sql.includes("AS spent FROM runs")) return { rows: [{ spent: "0" }] };
    return { rowCount: 0, rows: [] };
  },
} as unknown as Db;

// Proposals, jobs and lessons, as earlier runs left them on disk: the owner's from before D19 say nobody.
const proposalsDir = path.join(dir, "proposals");
const proposal = (project: string) => {
  const id = `${project}-a9be953-2026-11-30T10-00-00-000Z`;
  mkdirSync(path.join(proposalsDir, id), { recursive: true });
  writeFileSync(path.join(proposalsDir, id, "result.json"), JSON.stringify({ status: "not ready", headline: "Not ready.", goal: `Fix ${project}.`, repoRoot: repo, base: "main", baseCommit: "a9be953" }));
  writeFileSync(path.join(proposalsDir, id, "change.patch"), "diff --git a/a.js b/a.js\n");
  return id;
};
const proposals = { shop: proposal("shop"), a: proposal("a-proj"), b: proposal("b-proj") };

const jobsDir = path.join(dir, "jobs");
mkdirSync(jobsDir);
const job = (id: string, project: string, owner?: string) =>
  writeFileSync(path.join(jobsDir, `${id}.json`), JSON.stringify({ id, kind: "plan", project, state: "done", message: "Done.", startedAt: new Date().toISOString(), plan: { project, base: "main", specs: [], shared: [] }, ...(owner ? { owner } : {}) }));
job("0000000000a1", "shop");
job("0000000000a2", "a-proj", "github:5001");
job("0000000000a3", "b-proj", "github:5002");

const lessonsDir = path.join(dir, "lessons");
mkdirSync(lessonsDir);
const lesson = (id: string, learner: string, owner?: string) =>
  writeFileSync(
    path.join(lessonsDir, `${id}.json`),
    JSON.stringify({ id, state: "done", message: "draft", startedAt: new Date().toISOString(), record: { lesson: newLesson(id, learner, "beginner", "booking-date", new Date().toISOString()), spentUsd: 0 }, ...(owner ? { owner } : {}) }),
  );
lesson("0000000000b1", "Salem");
lesson("0000000000b2", "github:5001", "github:5001");
lesson("0000000000b3", "github:5002", "github:5002");

let screen: Server;
before(async () => {
  githubServer = createServer(standInGitHub);
  await new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", resolve));
  githubUrl = `http://127.0.0.1:${(githubServer.address() as AddressInfo).port}`;
  const handle = createApp(
    {
      db,
      config: parseConfig({
        DATABASE_URL: "postgres://unused",
        DEVCREW_WEB_PUBLIC_URL: site,
        DEVCREW_WEB_PASSWORD: password,
        DEVCREW_GITHUB_APP_CLIENT_ID: clientId,
        DEVCREW_GITHUB_APP_CLIENT_SECRET: clientSecret,
        DEVCREW_GITHUB_APP_SLUG: "your-agentors-test",
        DEVCREW_TOKEN_KEY: Buffer.alloc(32, 3).toString("base64"),
      }),
      callModel: async () => {
        throw new Error("no model call in these tests");
      },
      loadEmbedder: async () => {
        throw new Error("no embedding in these tests");
      },
      staticDir: path.join(import.meta.dirname, "..", "web"),
      envFile: path.join(dir, ".env"),
      proposalsDir,
      jobsDir,
      lessonsDir,
      practiceCopies: path.join(dir, "practice"),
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
        headers: {
          Host: "app.example.test",
          ...(cookie ? { Cookie: cookie } : {}),
          ...(text ? { Origin: site, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}),
        },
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

/** Signs a person in through the stand-in GitHub, as a browser does. */
async function signIn(user: typeof alpha): Promise<string> {
  const started = await send("GET", "/auth/github", undefined);
  const authorize = new URL(String(started.headers.location));
  const stateCookie = ((started.headers["set-cookie"] as string[])[0] ?? "").split(";")[0]!;
  const code = `code-${user.id}-${codes.size}`;
  codes.set(code, { challenge: authorize.searchParams.get("code_challenge")!, user });
  const back = await send("GET", `/auth/github/callback?code=${code}&state=${authorize.searchParams.get("state")}`, stateCookie);
  return sessionOf(back);
}

let owner = "";
let a = "";
let b = "";

test("each list holds only one's own, and everything from before is the owner's", async () => {
  owner = sessionOf(await send("POST", "/api/sign-in", undefined, { password }));
  a = await signIn(alpha);
  b = await signIn(beta);
  const list = async (pathname: string, who: string) => JSON.parse((await send("GET", pathname, who)).text);

  assert.deepEqual((await list("/api/projects", owner)).map((p: { name: string }) => p.name), ["shop"]);
  assert.deepEqual((await list("/api/projects", a)).map((p: { name: string }) => p.name), ["a-proj"]);
  assert.deepEqual((await list("/api/projects", b)).map((p: { name: string }) => p.name), ["b-proj"]);
  assert.deepEqual((await list("/api/reviews", owner)).map((r: { id: string }) => String(r.id)), ["101"]);
  assert.deepEqual((await list("/api/reviews", a)).map((r: { id: string }) => String(r.id)), ["102"]);
  assert.deepEqual((await list("/api/proposals", owner)).map((p: { id: string }) => p.id), [proposals.shop]);
  assert.deepEqual((await list("/api/proposals", a)).map((p: { id: string }) => p.id), [proposals.a]);
  assert.deepEqual((await list("/api/learn/lessons", owner)).lessons.map((l: { id: string }) => l.id), ["0000000000b1"]);
  assert.deepEqual((await list("/api/learn/lessons?learner=Salem", a)).lessons.map((l: { id: string }) => l.id), ["0000000000b2"], "a person's own, whatever name is asked for");
  assert.deepEqual((await list("/api/learn/projects", a)).projects.map((p: { name: string }) => p.name), ["a-proj"]);
  assert.equal((await list("/api/learn/progress?learner=Salem", a)).learner, "github:5001", "a person's progress is always their own");

  // One's own, opened.
  for (const pathname of ["/api/jobs/0000000000a2", "/api/reviews/102", `/api/proposals/${proposals.a}`, "/api/learn/lessons/0000000000b2", "/api/ask?project=a-proj", "/api/projects/a-proj/branches"]) {
    assert.equal((await send("GET", pathname, a)).status, 200, pathname);
  }
  for (const pathname of ["/api/jobs/0000000000a1", "/api/reviews/101", `/api/proposals/${proposals.shop}`, "/api/learn/lessons/0000000000b1"]) {
    assert.equal((await send("GET", pathname, owner)).status, 200, `the owner's ${pathname}`);
  }

  // The header: a person sees their own month (G6); the screen's folders are the owner's.
  const status = await list("/api/status", a);
  assert.equal(status.spentUsd, 0);
  assert.equal(status.capUsd, 5);
  assert.equal(status.projectsRoot, null);
  assert.ok((await list("/api/status", owner)).projectsRoot);
  assert.equal((await list("/api/status", owner)).capUsd, 20, "the owner sees the screen's month");

  // History's spending: a person their own month; the owner each person's part and their own, adding up to the month.
  const mine = await list("/api/spend", a);
  assert.deepEqual({ person: mine.person, spentUsd: mine.spentUsd, capUsd: mine.capUsd }, { person: true, spentUsd: 0, capUsd: 5 });
  assert.match(mine.startsAgain, /^1 [A-Z][a-z]+$/);
  const all = await list("/api/spend", owner);
  assert.deepEqual(all.people, []);
  assert.equal(all.ownerUsd + all.people.reduce((s: number, p: { usd: number }) => s + p.usd, 0), all.totalUsd);
  assert.equal(all.peopleShareUsd, 10);
});

test("another person's project, job, proposal, review, question or lesson answers 404, and so do the owner's to a person", async () => {
  const spec = { ticket: "A ticket.", title: "T", goal: "G.", files: ["a.js"], checks: [{ id: "c", file: "a.js", pattern: "a", must: "match", why: "w" }], forYou: [] };
  const otherThings = (project: string, jobId: string, proposalId: string, reviewId: string, lessonId: string): [string, string, unknown?][] => [
    ["GET", `/api/jobs/${jobId}`],
    ["POST", `/api/jobs/${jobId}/carry-on`],
    ["POST", `/api/plans/${jobId}/state`, { specs: [] }],
    ["GET", `/api/projects/${project}/branches`],
    ["POST", `/api/projects/${project}/remove`, { confirm: project }],
    ["GET", `/api/ask?project=${project}`],
    ["POST", "/api/ask", { project, question: "Where?" }],
    ["POST", "/api/plan", { project, base: "main", head: "main" }],
    ["POST", "/api/reviews", { project, base: "main", head: "main" }],
    ["POST", "/api/specs", { project, base: "main", ticket: "A ticket." }],
    ["POST", "/api/plans", { project, base: "main", request: "A request." }],
    ["POST", "/api/plans/run", { project, base: "main", specs: [{ name: "spec-1", spec }] }],
    ["POST", "/api/implement/plan", { project, base: "main", spec }],
    ["POST", "/api/implement", { project, base: "main", spec }],
    ["GET", `/api/reviews/${reviewId}`],
    ["POST", `/api/reviews/${reviewId}/decisions`, { file: "a.js", line: 1, choice: "fixed" }],
    ["GET", `/api/reviews/${reviewId}/code?file=a.js&line=1`],
    ["GET", `/api/reviews/${reviewId}/markdown`],
    ["GET", `/api/proposals/${proposalId}`],
    ["POST", `/api/proposals/${proposalId}/fix-advice`],
    ["POST", `/api/proposals/${proposalId}/fix`, {}],
    ["POST", `/api/proposals/${proposalId}/outside`, { accept: true }],
    ["GET", `/api/learn/lessons/${lessonId}`],
    ["POST", `/api/learn/lessons/${lessonId}/guess`, { picked: 0 }],
    ["POST", `/api/learn/lessons/${lessonId}/plan-ok`, { answers: [] }],
    ["POST", `/api/learn/lessons/${lessonId}/change-task`, {}],
    ["POST", `/api/learn/lessons/${lessonId}/send`],
    ["GET", `/api/learn/lessons/${lessonId}/code`],
    ["POST", "/api/learn/lessons", { learner: "Salem", project, branch: "main", ticket: "A task.", level: "beginner" }],
  ];
  const tries: [string, string, [string, string, unknown?][]][] = [
    ["person A, on B's", a, otherThings("b-proj", "0000000000a3", proposals.b, "103", "0000000000b3")],
    ["person A, on the owner's", a, otherThings("shop", "0000000000a1", proposals.shop, "101", "0000000000b1")],
    ["the owner, on A's", owner, otherThings("a-proj", "0000000000a2", proposals.a, "102", "0000000000b2")],
  ];
  for (const [who, cookie, list] of tries) {
    for (const [method, pathname, body] of list) {
      const answer = await send(method, pathname, cookie, body);
      assert.equal(answer.status, 404, `${who}: ${method} ${pathname} answered ${answer.status} ${answer.text.slice(0, 120)}`);
    }
  }
  // Nothing of theirs was touched: B's project and proposal are still B's.
  assert.equal((await send("GET", `/api/proposals/${proposals.b}`, b)).status, 200);
  assert.ok(!readFileSync(path.join(proposalsDir, proposals.b, "result.json"), "utf8").includes("accepted"));
});

test("the owner's own routes answer 403 to a person, and GitHub work waits for their own token (G7)", async () => {
  const ownerOnly: [string, string, unknown?][] = [
    ["GET", "/api/settings"],
    ["POST", "/api/settings", { changes: {} }],
    ["GET", "/api/keys"],
    ["POST", "/api/keys", { key: "DEVCREW_GITHUB_TOKEN", value: null }],
    ["POST", "/api/projects", { path: repo, name: "mine" }],
    ["GET", "/api/projects/folders"],
    ["POST", "/api/projects/pick-folder"],
    ["POST", "/api/uploads"],
    ["POST", "/api/uploads/0123456789abcdef", { files: [] }],
    ["POST", "/api/uploads/0123456789abcdef/done", { name: "mine" }],
    ["POST", "/api/projects/a-proj/tests", { clear: true }],
    ["POST", "/api/people/5002/block"],
  ];
  for (const [method, pathname, body] of ownerOnly) {
    const answer = await send(method, pathname, a, body);
    assert.equal(answer.status, 403, `${method} ${pathname}`);
    assert.match(JSON.parse(answer.text).error, /Only the owner of this screen/);
  }
  const gitHubWork: [string, string, unknown?][] = [
    ["GET", "/api/projects/github"],
    ["POST", "/api/projects/github", { repository: "alpha-person/a-proj" }],
    ["POST", "/api/projects/a-proj/refresh"],
    ["GET", "/api/projects/a-proj/issues"],
    ["POST", "/api/projects/a-proj/pull-requests", { number: 1 }],
    ["GET", `/api/proposals/${proposals.a}/pr`],
    ["POST", `/api/proposals/${proposals.a}/pr`, { confirm: "yes" }],
    ["POST", "/api/specs", { project: "a-proj", base: "devcrew/fix-1", ticket: "A ticket." }],
    ["POST", "/api/learn/lessons", { project: "a-proj", branch: "devcrew/fix-1", ticket: "A task.", level: "beginner" }],
  ];
  for (const [method, pathname, body] of gitHubWork) {
    const answer = await send(method, pathname, a, body);
    assert.equal(answer.status, 403, `${method} ${pathname}`);
    assert.match(JSON.parse(answer.text).error, /own GitHub access/);
  }
});

test("a project name is whoever's claimed it first, and a name used before is the owner's", async () => {
  // Through the screen: the owner cannot take a person's name.
  const taken = await send("POST", "/api/projects", owner, { path: repo, name: "a-proj" });
  assert.equal(taken.status, 409);
  assert.match(JSON.parse(taken.text).error, /"a-proj" is taken/);
  // A fresh name is claimed for whoever adds it; a name with a project or a run from before is the owner's.
  const person = { kind: "person", githubId: 5001, login: "alpha-person" } as const;
  await claimProject(db, "alpha-new", person);
  assert.equal(owners.get("alpha-new"), "github:5001");
  await claimProject(db, "alpha-new", person);
  await assert.rejects(claimProject(db, "alpha-new", OWNER), ProjectTaken);
  owners.delete("shop");
  await assert.rejects(claimProject(db, "shop", person), ProjectTaken, "a project from before is the owner's, claimed or not");
  assert.equal(owners.get("shop"), "owner");
  // The owner's typed learner names cannot look like a person's.
  const fake = await send("POST", "/api/learn/lessons", owner, { learner: "github:5001", level: "beginner", bugId: "booking-date" });
  assert.equal(fake.status, 400);
});
