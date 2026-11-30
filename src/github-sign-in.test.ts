// Sign in with GitHub (decision D19, item G3), against a stand-in GitHub on a local port: the whole trip through the
// screen's real server, every way a `state` can be wrong, a blocked person, and a token that never expires.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { createGitHubSignIn, createTokenKeeper, MAX_WAITING, SignInAgainError, SignInError, STATE_TTL_MS } from "./github-sign-in.ts";
import { open, saveTokens } from "./people.ts";
import { createApp } from "./web.ts";

// Made-up App values: nothing here is a real secret.
const clientId = "Iv23liSTANDINclient";
const clientSecret = "standin-client-secret-0000000000000000fake";
const app = { tokenKey: Buffer.alloc(32, 9).toString("base64") };
const site = "https://app.example.test";
const password = "correct horse battery";

/** The people GitHub knows in this test. */
const octo = { id: 5001, login: "octo-person", name: "Octo Person" };

// ---- A stand-in GitHub ------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}
const github = {
  /** Every request GitHub got, as it got it. */
  seen: [] as Seen[],
  /** Codes handed out by "signing in on github.com", each good once. */
  codes: new Map<string, { challenge: string; redirectUri: string; user: typeof octo }>(),
  /** Tokens handed out, and whose. */
  issued: new Map<string, typeof octo>(),
  /** Refresh tokens handed out. */
  refreshes: [] as string[],
  revoked: [] as string[],
  /** Tokens that no longer work: replaced by a refresh, or taken away with the App's access. */
  dead: new Set<string>(),
  /** Refresh tokens still good, and whose: each works once. */
  liveRefresh: new Map<string, typeof octo>(),
  /** How many refreshes GitHub was asked for. */
  refreshAsked: 0,
  /** When set, GitHub refuses every refresh (the App taken away, or 6 months over). */
  refuseRefresh: false,
  /** The people whose App access was taken away (DELETE …/grant). */
  grantsRevoked: [] as number[],
  /** When set, GitHub gives a token that never expires (the App's "Expire user authorization tokens" off). */
  noExpiry: false,
  count: 0,
};

/** Hands out a new pair for `user`, as GitHub's answer has it. */
function issue(user: typeof octo) {
  github.count += 1;
  const access = `ghu_STANDINaccess${String(github.count).padStart(6, "0")}`;
  const refresh = `ghr_STANDINrefresh${String(github.count).padStart(6, "0")}xxxxxxxxxx`;
  github.issued.set(access, user);
  github.refreshes.push(refresh);
  github.liveRefresh.set(refresh, user);
  return { access, refresh };
}
let githubServer: Server;
let githubUrl = "";

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => resolve(text));
  });
}

async function standInGitHub(request: IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
  const body = await readBody(request);
  github.seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
  const url = new URL(request.url ?? "/", githubUrl);
  const reply = (status: number, data?: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(data === undefined ? "" : JSON.stringify(data));
  };
  if (request.method === "POST" && url.pathname === "/login/oauth/access_token") {
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) return reply(200, { error: "incorrect_client_credentials" });
    if (form.get("grant_type") === "refresh_token") {
      // A refresh: the refresh token works once, and both old tokens stop working.
      github.refreshAsked += 1;
      const old = form.get("refresh_token") ?? "";
      const user = github.liveRefresh.get(old);
      if (!user || github.refuseRefresh) return reply(200, { error: "bad_refresh_token" });
      github.liveRefresh.delete(old);
      for (const [token, owner] of github.issued) if (owner.id === user.id) github.dead.add(token);
      const pair = issue(user);
      return reply(200, { access_token: pair.access, expires_in: 28800, refresh_token: pair.refresh, refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" });
    }
    const code = github.codes.get(form.get("code") ?? "");
    github.codes.delete(form.get("code") ?? "");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!code || code.challenge !== challenge) return reply(200, { error: "bad_verification_code" });
    if (form.get("redirect_uri") !== code.redirectUri) return reply(200, { error: "redirect_uri_mismatch" });
    const { access, refresh } = issue(code.user);
    return reply(
      200,
      github.noExpiry
        ? { access_token: access, token_type: "bearer", scope: "" }
        : { access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" },
    );
  }
  if (request.method === "GET" && url.pathname === "/user") {
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    const user = github.dead.has(token) ? undefined : github.issued.get(token);
    return user ? reply(200, { ...user, avatar_url: "https://example.test/a.png" }) : reply(401, { message: "Bad credentials" });
  }
  if (request.method === "DELETE" && url.pathname === `/applications/${clientId}/grant`) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    if (request.headers.authorization !== `Basic ${basic}`) return reply(401, { message: "Requires authentication" });
    const user = github.issued.get(String(JSON.parse(body).access_token));
    if (!user) return reply(422, { message: "Validation Failed" });
    github.grantsRevoked.push(user.id);
    for (const [token, owner] of github.issued) if (owner.id === user.id) github.dead.add(token);
    for (const [token, owner] of github.liveRefresh) if (owner.id === user.id) github.liveRefresh.delete(token);
    return reply(204);
  }
  if (request.method === "DELETE" && url.pathname === `/applications/${clientId}/token`) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    if (request.headers.authorization !== `Basic ${basic}`) return reply(401, { message: "Requires authentication" });
    github.revoked.push(String(JSON.parse(body).access_token));
    return reply(204);
  }
  reply(404, { message: "Not Found" });
}

/**
 * Plays the person signing in on github.com: reads what the screen sent the browser there, and answers the way GitHub
 * does, with a code for that challenge. Returns the callback's path and query on the screen.
 */
function signInOnGitHub(authorizeUrl: string, user = octo): string {
  const url = new URL(authorizeUrl);
  assert.equal(url.origin + url.pathname, `${githubUrl}/login/oauth/authorize`);
  const params = url.searchParams;
  assert.equal(params.get("client_id"), clientId);
  assert.equal(params.get("redirect_uri"), `${site}/auth/github/callback`);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.match(params.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.equal(params.get("allow_signup"), "false");
  const code = `standin-code-${github.codes.size}-${Date.now()}`;
  github.codes.set(code, { challenge: params.get("code_challenge")!, redirectUri: params.get("redirect_uri")!, user });
  const back = new URL(params.get("redirect_uri")!);
  back.search = new URLSearchParams({ code, state: params.get("state") ?? "" }).toString();
  return back.pathname + back.search;
}

// ---- The screen, behind its public address, with a stand-in people table -----------------------------------------

const people = new Map<number, Record<string, unknown>>();
const db = {
  query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes("INSERT INTO people")) {
      const [id, login, name, access, accessAt, refresh, refreshAt] = params;
      const before = people.get(Number(id)) ?? { blocked: false, trusted: false };
      people.set(Number(id), {
        ...before,
        github_id: id,
        login,
        name,
        access_token_sealed: access,
        access_expires_at: accessAt,
        refresh_token_sealed: refresh,
        refresh_expires_at: refreshAt,
        needs_sign_in: false,
      });
      return { rows: [] };
    }
    const row = people.get(Number(params[0]));
    if (sql.includes("SELECT blocked FROM people")) return { rows: row ? [{ blocked: row.blocked }] : [] };
    if (sql.includes("SELECT access_token_sealed")) return { rows: row && !row.needs_sign_in && row.access_token_sealed ? [row] : [] };
    if (sql.includes("UPDATE people SET access_token_sealed = $2")) {
      // replaceTokens: only while kept, and not blocked.
      if (!row || !row.access_token_sealed || row.needs_sign_in || row.blocked) return { rows: [], rowCount: 0 };
      const [, access, accessAt, refresh, refreshAt] = params;
      Object.assign(row, { access_token_sealed: access, access_expires_at: accessAt, refresh_token_sealed: refresh, refresh_expires_at: refreshAt });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET access_token_sealed = NULL")) {
      if (row) Object.assign(row, { access_token_sealed: null, access_expires_at: null, refresh_token_sealed: null, refresh_expires_at: null, needs_sign_in: true });
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("UPDATE people SET blocked")) {
      if (row) row.blocked = params[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("UPDATE people SET trusted")) {
      if (row) row.trusted = params[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("SELECT trusted, blocked FROM people")) return { rows: row ? [{ trusted: row.trusted, blocked: row.blocked }] : [] };
    if (sql.includes("FROM people ORDER BY last_signed_in_at")) {
      return { rows: [...people.values()].map((p) => ({ ...p, last_signed_in_at: new Date(0), signed_in: Boolean(p.access_token_sealed) })) };
    }
    return { rows: [] };
  },
} as unknown as Db;

let clock = Date.parse("2026-11-30T18:00:00Z");
const dir = mkdtempSync(path.join(tmpdir(), "devcrew-github-sign-in-"));
let screen: Server;
/** What the screen wrote to its error log during the tests. */
const logged: string[] = [];
const realError = console.error;

before(async () => {
  githubServer = createServer((request, response) => void standInGitHub(request, response));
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
        DEVCREW_TOKEN_KEY: app.tokenKey,
      }),
      callModel: async () => {
        throw new Error("no model call in these tests");
      },
      loadEmbedder: async () => ({}) as Embedder,
      staticDir: path.join(import.meta.dirname, "..", "web"),
      envFile: path.join(dir, ".env"),
      proposalsDir: path.join(dir, "proposals"),
      jobsDir: path.join(dir, "jobs"),
      lessonsDir: path.join(dir, "lessons"),
      practiceCopies: path.join(dir, "practice"),
      gitHubSignIn: { webUrl: githubUrl, apiUrl: githubUrl, now: () => clock },
    },
    ["app.example.test"],
    [site],
  );
  screen = createServer((request, response) => void handle(request, response));
  await new Promise<void>((resolve) => screen.listen(0, "127.0.0.1", resolve));
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
});

after(() => {
  console.error = realError;
  screen.close();
  githubServer.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  headers: IncomingMessage["headers"];
  text: string;
}
/** Every answer the screen gave, to check no token ever left it. */
const answers: Answer[] = [];

/** A browser's request to the screen as the proxy passes it on. */
function send(method: string, pathname: string, options: { cookie?: string; body?: unknown } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: (screen.address() as AddressInfo).port,
        path: pathname,
        method,
        headers: {
          Host: "app.example.test",
          ...(options.cookie ? { Cookie: options.cookie } : {}),
          ...(method === "POST" ? { Origin: site } : {}),
          ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => {
          const answer = { status: response.statusCode ?? 0, headers: response.headers, text };
          answers.push(answer);
          resolve(answer);
        });
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

const cookiesOf = (answer: Answer): string[] => (answer.headers["set-cookie"] as string[] | undefined) ?? [];
const cookieNamed = (answer: Answer, name: string) => cookiesOf(answer).find((c) => c.startsWith(`${name}=`));
/** Where a moving-on page goes. */
const movesTo = (answer: Answer) => /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(answer.text)?.[1];

/** Starts a sign-in as a browser: the address GitHub is opened at, and the browser's state cookie. */
async function start(): Promise<{ authorize: string; stateCookie: string }> {
  const started = await send("GET", "/auth/github");
  assert.equal(started.status, 302);
  const cookie = cookieNamed(started, "devcrew_github_state");
  assert.ok(cookie, "a state cookie");
  return { authorize: String(started.headers.location), stateCookie: cookie.split(";")[0]! };
}

test("a whole sign-in with GitHub: state and PKCE, the tokens kept sealed, and a session that knows who it is", async () => {
  const started = await send("GET", "/auth/github");
  assert.equal(started.status, 302);
  const stateCookie = cookieNamed(started, "devcrew_github_state")!;
  for (const flag of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/auth/github", "Max-Age=600"]) assert.ok(stateCookie.includes(flag), flag);
  const authorize = new URL(String(started.headers.location));
  assert.equal(stateCookie.split(";")[0], `devcrew_github_state=${authorize.searchParams.get("state")}`, "the cookie holds the state GitHub is sent");
  assert.match(authorize.searchParams.get("state")!, /^[A-Za-z0-9_-]{43}$/, "32 random bytes");

  const back = await send("GET", signInOnGitHub(authorize.href), { cookie: stateCookie.split(";")[0] });
  assert.equal(back.status, 200);
  assert.equal(movesTo(back), "/", "on to the screen, by a page, not a redirect");
  assert.match(back.text, /<a href="\/">Continue to Your Agentors<\/a>/);
  assert.match(cookieNamed(back, "devcrew_github_state")!, /^devcrew_github_state=; .*Max-Age=0/, "the state cookie is cleared");
  const session = cookieNamed(back, "devcrew_session")!;
  for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.ok(session.includes(flag), flag);

  // GitHub got the PKCE secret that matches the challenge (its check passed), the App's secret, and the same callback.
  const swap = github.seen.find((r) => r.url === "/login/oauth/access_token")!;
  assert.equal(swap.headers.accept, "application/json");
  assert.equal(new URLSearchParams(swap.body).get("redirect_uri"), `${site}/auth/github/callback`);
  assert.match(new URLSearchParams(swap.body).get("code_verifier")!, /^[A-Za-z0-9_-]{43}$/);

  // Kept: the person, not trusted, with both tokens sealed and nothing readable of them in the row.
  const row = people.get(octo.id)!;
  assert.equal(row.login, "octo-person");
  assert.equal(row.trusted, false);
  assert.equal(open(app, octo.id, "access", String(row.access_token_sealed)), "ghu_STANDINaccess000001");
  assert.doesNotMatch(JSON.stringify(row), /STANDIN/);

  // The session is the person's: the screen's page opens, and the owner's Settings do not (G5).
  const me = await send("GET", "/api/me", { cookie: session.split(";")[0] });
  // Who is signed in (G9): the login, not trusted yet, and where to pick repositories on GitHub.
  assert.deepEqual(JSON.parse(me.text), { kind: "person", login: "octo-person", trusted: false, installUrl: "https://github.com/apps/your-agentors-test/installations/new" });
  assert.match((await send("GET", "/", { cookie: session.split(";")[0] })).text, /<script src="\/app\.js">/);
  const closed = await send("GET", "/api/settings", { cookie: session.split(";")[0] });
  assert.equal(closed.status, 403);
  assert.match(JSON.parse(closed.text).error, /Only the owner of this screen/);

  // The password still signs the owner in, beside GitHub.
  const owner = await send("POST", "/api/sign-in", { body: { password } });
  assert.equal(owner.status, 200);
  assert.deepEqual(JSON.parse((await send("GET", "/api/me", { cookie: cookieNamed(owner, "devcrew_session")!.split(";")[0] })).text), { kind: "owner", signIn: true, gitHubSignIn: true });
  // The sign-in page asks, before anyone signs in, whether to show the GitHub button.
  assert.deepEqual(JSON.parse((await send("GET", "/auth/github/available")).text), { on: true });

  // A second sign-in replaces both tokens; still one person.
  const again = await start();
  const second = await send("GET", signInOnGitHub(again.authorize), { cookie: again.stateCookie });
  assert.equal(movesTo(second), "/");
  assert.equal(open(app, octo.id, "access", String(people.get(octo.id)!.access_token_sealed)), "ghu_STANDINaccess000002");
  assert.equal(people.size, 1);
});

test("a state that is missing, wrong, used, too old or another browser's is refused before GitHub is asked anything", async () => {
  const swaps = () => github.seen.filter((r) => r.url === "/login/oauth/access_token").length;
  const before = swaps();
  const refusedWith = async (pathname: string, cookie: string | undefined, why: string, reason = "expired") => {
    const answer = await send("GET", pathname, cookie ? { cookie } : {});
    assert.equal(answer.status, 200, why);
    assert.equal(movesTo(answer), `/#signin=${reason}`, why);
    assert.equal(cookieNamed(answer, "devcrew_session"), undefined, `${why}: no session`);
  };

  const first = await start();
  const callback = signInOnGitHub(first.authorize);
  const code = new URL(callback, site).searchParams.get("code")!;
  await refusedWith(`/auth/github/callback?code=${code}`, first.stateCookie, "no state");
  await refusedWith(`/auth/github/callback?code=${code}&state=${"x".repeat(43)}`, first.stateCookie, "a state this server never made");
  await refusedWith(callback, undefined, "no state cookie in this browser");
  const other = await start();
  await refusedWith(callback, other.stateCookie, "another browser's state cookie");
  // Each of those used the state up: the right browser cannot use it either now.
  await refusedWith(callback, first.stateCookie, "a used state");

  const late = await start();
  clock += STATE_TTL_MS + 1;
  await refusedWith(signInOnGitHub(late.authorize), late.stateCookie, "over 10 minutes old");
  assert.equal(swaps(), before, "GitHub was never asked to swap a code");

  // Cancelled on GitHub: back to the sign-in page, saying so.
  const cancelled = await start();
  const state = new URL(cancelled.authorize).searchParams.get("state")!;
  await refusedWith(`/auth/github/callback?error=access_denied&state=${state}`, cancelled.stateCookie, "cancelled", "cancelled");
});

test("a blocked person, and a token that never expires, are refused, and their token is revoked at once", async () => {
  people.set(7002, { github_id: 7002, login: "blocked-person", blocked: true, trusted: false, access_token_sealed: null });
  const blocked = { id: 7002, login: "blocked-person", name: "Blocked" };
  const tryOnce = await start();
  const answer = await send("GET", signInOnGitHub(tryOnce.authorize, blocked), { cookie: tryOnce.stateCookie });
  assert.equal(movesTo(answer), "/#signin=blocked");
  assert.equal(cookieNamed(answer, "devcrew_session"), undefined);
  const given = [...github.issued].find(([, user]) => user.id === 7002)![0];
  assert.ok(github.revoked.includes(given), "the blocked person's token was revoked");
  assert.equal(people.get(7002)!.access_token_sealed, null, "nothing kept");

  github.noExpiry = true;
  try {
    const forever = await start();
    const refused = await send("GET", signInOnGitHub(forever.authorize, { id: 7003, login: "forever-person", name: "F" }), { cookie: forever.stateCookie });
    assert.equal(movesTo(refused), "/#signin=failed");
    assert.equal(cookieNamed(refused, "devcrew_session"), undefined);
    const token = [...github.issued].find(([, user]) => user.id === 7003)![0];
    assert.ok(github.revoked.includes(token), "the never-expiring token was revoked");
    assert.equal(people.has(7003), false);
    assert.ok(logged.some((line) => /never expires/.test(line)), "the log says why in plain words");
  } finally {
    github.noExpiry = false;
  }
});

test("after installing the App, GitHub's visitor moves on to the Projects page", async () => {
  const answer = await send("GET", "/auth/github/installed?installation_id=1&setup_action=install");
  assert.equal(movesTo(answer), "/#/projects");
  assert.equal(answer.headers["set-cookie"], undefined);
});

test("a token is refreshed 5 minutes before it ends, once at a time, and a refused refresh means signing in again", async () => {
  const start = Date.parse("2026-12-01T09:00:00Z");
  let now = start;
  const signIn = createGitHubSignIn({ clientId, clientSecret, callbackUrl: `${site}/auth/github/callback`, webUrl: githubUrl, apiUrl: githubUrl, now: () => now });
  const keeper = createTokenKeeper({ db, app, signIn, now: () => now });
  const user = { id: 6001, login: "refresh-person", name: "R" };
  const started = signIn.start();
  const signedIn = await signIn.finish(new URL(signInOnGitHub(started.url, user), site).searchParams, started.state);
  await saveTokens(db, app, signedIn.person, signedIn.tokens);
  const asked = () => github.refreshAsked;
  const before = asked();
  const minutes = (m: number) => start + m * 60_000;

  now = minutes(7 * 60 + 54);
  assert.equal(await keeper.tokenFor(6001), signedIn.tokens.access, "at 7 h 54 min the token still has 6 minutes: no refresh");
  assert.equal(asked(), before);

  now = minutes(7 * 60 + 56);
  const second = await keeper.tokenFor(6001);
  assert.notEqual(second, signedIn.tokens.access, "at 7 h 56 min it is refreshed first");
  assert.equal(asked(), before + 1);
  assert.ok(github.dead.has(signedIn.tokens.access), "GitHub replaced the old pair");
  assert.equal(await keeper.tokenFor(6001), second, "the new one is kept and handed out");

  // Two calls at once, both needing a refresh: GitHub is asked once, and both get the same new token.
  now = minutes(7 * 60 + 56 + 7 * 60 + 56);
  const [a, b] = await Promise.all([keeper.tokenFor(6001), keeper.tokenFor(6001)]);
  assert.equal(a, b);
  assert.notEqual(a, second);
  assert.equal(asked(), before + 2);

  // GitHub refuses (the App taken away, or 6 months over): both tokens forgotten, sign in again, GitHub not asked again.
  github.refuseRefresh = true;
  try {
    now += 8 * 60 * 60 * 1000;
    await assert.rejects(keeper.tokenFor(6001), SignInAgainError);
    assert.equal(people.get(6001)!.access_token_sealed, null);
    assert.equal(people.get(6001)!.needs_sign_in, true);
    const after = asked();
    await assert.rejects(keeper.tokenFor(6001), /Sign in with GitHub again/);
    assert.equal(asked(), after);
  } finally {
    github.refuseRefresh = false;
  }

  // GitHub out of reach: the tokens stay for the next try. Over 6 months: forgotten without asking GitHub.
  const unreachable = createTokenKeeper({
    db,
    app,
    now: () => now,
    signIn: {
      refresh: async () => {
        throw new SignInError("failed", "GitHub could not be reached to refresh a token. Try again in a minute.");
      },
    },
  });
  const old = { access: "ghu_STANDINold000001", accessExpiresAt: new Date(now - 1000), refresh: "ghr_STANDINold000001xxxxxxxxxx", refreshExpiresAt: new Date(now + 1000 * 60 * 60) };
  await saveTokens(db, app, { githubId: 6002, login: "offline-person" }, old);
  await assert.rejects(unreachable.tokenFor(6002), (error: unknown) => error instanceof SignInError && !(error instanceof SignInAgainError));
  assert.notEqual(people.get(6002)!.access_token_sealed, null, "kept for the next try");
  await saveTokens(db, app, { githubId: 6002, login: "offline-person" }, { ...old, refreshExpiresAt: new Date(now - 1) });
  await assert.rejects(unreachable.tokenFor(6002), /over 6 months old/);
  assert.equal(people.get(6002)!.access_token_sealed, null);
});

/** Signs octo in as one more browser; returns its session cookie. */
async function octoSignsIn(): Promise<string> {
  const started = await start();
  const back = await send("GET", signInOnGitHub(started.authorize), { cookie: started.stateCookie });
  assert.equal(movesTo(back), "/", "signed in");
  return cookieNamed(back, "devcrew_session")!.split(";")[0]!;
}

test("Sign out ends one session; forgetting my GitHub ends them all, deletes the tokens and takes the App's access away", async () => {
  const first = await octoSignsIn();
  const second = await octoSignsIn();
  const out = await send("POST", "/api/sign-out", { cookie: first, body: {} });
  assert.equal(out.status, 200);
  assert.match(cookieNamed(out, "devcrew_session")!, /^devcrew_session=; .*Max-Age=0/);
  assert.equal((await send("GET", "/api/me", { cookie: first })).status, 401, "this browser is signed out");
  assert.equal((await send("GET", "/api/me", { cookie: second })).status, 200, "the other browser is not");
  assert.notEqual(people.get(octo.id)!.access_token_sealed, null, "sign out keeps the tokens");

  const owner = cookieNamed(await send("POST", "/api/sign-in", { body: { password } }), "devcrew_session")!.split(";")[0]!;
  assert.equal((await send("POST", "/api/forget-github", { cookie: owner, body: {} })).status, 400, "the owner has no GitHub here to forget");

  const third = await octoSignsIn();
  const forgot = await send("POST", "/api/forget-github", { cookie: second, body: {} });
  assert.equal(forgot.status, 200);
  for (const session of [second, third]) assert.equal((await send("GET", "/api/me", { cookie: session })).status, 401, "every session of that person ended");
  assert.equal(people.get(octo.id)!.access_token_sealed, null);
  assert.equal(people.get(octo.id)!.needs_sign_in, true);
  assert.ok(github.grantsRevoked.includes(octo.id), "the App's access was taken away at GitHub");
  assert.equal((await send("GET", "/api/me", { cookie: owner })).status, 200, "the owner is still signed in");

  // Signing in again later works as a first time.
  assert.equal((await send("GET", "/api/me", { cookie: await octoSignsIn() })).status, 200);
});

test("Block ends a person's sessions, forgets their GitHub and refuses them until Unblock, and only the owner can", async () => {
  const session = await octoSignsIn();
  assert.equal((await send("POST", `/api/people/${octo.id}/block`, { cookie: session, body: {} })).status, 403, "a person cannot block");
  const owner = cookieNamed(await send("POST", "/api/sign-in", { body: { password } }), "devcrew_session")!.split(";")[0]!;
  const revokedBefore = github.grantsRevoked.length;

  const blocked = await send("POST", `/api/people/${octo.id}/block`, { cookie: owner, body: {} });
  assert.deepEqual(JSON.parse(blocked.text), { githubId: octo.id, blocked: true });
  assert.equal((await send("GET", "/api/me", { cookie: session })).status, 401, "signed out at once");
  assert.equal(people.get(octo.id)!.access_token_sealed, null);
  assert.equal(github.grantsRevoked.length, revokedBefore + 1);
  const refused = await start();
  assert.equal(movesTo(await send("GET", signInOnGitHub(refused.authorize), { cookie: refused.stateCookie })), "/#signin=blocked");
  assert.equal((await send("POST", "/api/people/424242/block", { cookie: owner, body: {} })).status, 404, "nobody by that id");

  const unblocked = await send("POST", `/api/people/${octo.id}/unblock`, { cookie: owner, body: {} });
  assert.deepEqual(JSON.parse(unblocked.text), { githubId: octo.id, blocked: false });
  assert.equal((await send("GET", "/api/me", { cookie: await octoSignsIn() })).status, 200, "back in after Unblock");
});

test("People on Settings: the owner sees everyone who signed in and ticks Trusted; a person sees neither (G9)", async () => {
  const session = await octoSignsIn();
  const owner = cookieNamed(await send("POST", "/api/sign-in", { body: { password } }), "devcrew_session")!.split(";")[0]!;
  assert.equal((await send("GET", "/api/people", { cookie: session })).status, 403, "a person cannot see who else is here");
  assert.equal((await send("POST", `/api/people/${octo.id}/trust`, { cookie: session, body: {} })).status, 403, "nor trust themselves");

  const list = JSON.parse((await send("GET", "/api/people", { cookie: owner })).text);
  assert.equal(list.on, true);
  const octoRow = list.people.find((p: { login: string }) => p.login === "octo-person");
  assert.deepEqual({ trusted: octoRow.trusted, blocked: octoRow.blocked, signedIn: octoRow.signedIn, spentUsd: octoRow.spentUsd }, { trusted: false, blocked: false, signedIn: true, spentUsd: 0 });
  assert.equal(list.capUsd, 5);
  assert.equal(list.peopleShareUsd, 10);
  assert.ok(!JSON.stringify(list).includes("v1."), "no sealed token in the list");

  // Trusted: their own page says so; untrusting takes it back.
  assert.deepEqual(JSON.parse((await send("POST", `/api/people/${octo.id}/trust`, { cookie: owner, body: {} })).text), { githubId: octo.id, trusted: true });
  assert.equal(JSON.parse((await send("GET", "/api/me", { cookie: session })).text).trusted, true);
  assert.deepEqual(JSON.parse((await send("POST", `/api/people/${octo.id}/untrust`, { cookie: owner, body: {} })).text), { githubId: octo.id, trusted: false });
  assert.equal(JSON.parse((await send("GET", "/api/me", { cookie: session })).text).trusted, false);
  assert.equal((await send("POST", "/api/people/424242/trust", { cookie: owner, body: {} })).status, 404);
});

test("no token, code or secret ever leaves in an answer, a URL GitHub saw, or the log", async () => {
  const tokens = [...github.issued.keys()];
  assert.ok(tokens.length >= 4, "the tests above signed in several times");
  assert.equal(github.refreshes.length, tokens.length);
  const secrets = [...tokens, ...github.refreshes, clientSecret, app.tokenKey];
  const everything = [
    ...answers.map((a) => JSON.stringify(a.headers) + a.text),
    ...github.seen.map((r) => r.url),
    ...logged,
  ].join("\n");
  for (const secret of secrets) assert.ok(!everything.includes(secret), `${secret.slice(0, 12)}… leaked`);
  // Tokens went only where they belong: the Authorization header and the revoke body.
  assert.ok(github.seen.some((r) => r.url === "/user" && /^Bearer ghu_STANDIN/.test(String(r.headers.authorization))));
});

test("at most 500 sign-ins wait at once, and a waiting one is gone after 10 minutes", () => {
  let now = 0;
  const signIn = createGitHubSignIn({ clientId, clientSecret, callbackUrl: `${site}/auth/github/callback`, apiUrl: "http://unused.test", now: () => now });
  for (let i = 0; i < MAX_WAITING; i++) signIn.start();
  assert.throws(() => signIn.start(), (error: unknown) => error instanceof SignInError && error.reason === "busy");
  now += STATE_TTL_MS;
  assert.equal(signIn.waitingCount(), 0);
  assert.doesNotThrow(() => signIn.start());
});

test("without the App set up, there is no sign-in with GitHub", async () => {
  const handle = createApp(
    {
      db,
      config: parseConfig({ DATABASE_URL: "postgres://unused", DEVCREW_WEB_PUBLIC_URL: site, DEVCREW_WEB_PASSWORD: password }),
      callModel: async () => {
        throw new Error("no model call");
      },
      loadEmbedder: async () => ({}) as Embedder,
      staticDir: path.join(import.meta.dirname, "..", "web"),
      jobsDir: path.join(dir, "jobs-off"),
      lessonsDir: path.join(dir, "lessons-off"),
    },
    ["app.example.test"],
    [site],
  );
  const off = createServer((request, response) => void handle(request, response));
  await new Promise<void>((resolve) => off.listen(0, "127.0.0.1", resolve));
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        { host: "127.0.0.1", port: (off.address() as AddressInfo).port, path: "/auth/github", method: "GET", headers: { Host: "app.example.test" } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(status, 401, "only the sign-in page, as before");
  } finally {
    off.close();
  }
});
