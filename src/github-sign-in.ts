// Sign in with GitHub, through the Your Agentors GitHub App (decision D19, 2026-11-30).
//
// GitHub's web application flow for a GitHub App, as GitHub's documentation describes it (read 2026-11-30, see
// PROGRESS.md): the browser is sent to github.com/login/oauth/authorize with a random `state` and a PKCE challenge;
// GitHub sends it back to the callback with a code; the code, the PKCE secret and the App's client secret are swapped
// for the person's two tokens (8 hours, and a 6-month refresh token); GET /user says who they are.
//
// What this file guards:
// - `state` is one this server made, under 10 minutes old, used once, and the same as the browser's own cookie, so
//   nobody can sign someone else in to their own account. A bad one is refused before GitHub is asked anything.
// - The PKCE secret never leaves this server until the swap, so a stolen code is useless to anyone else.
// - Tokens go only into an Authorization header or the revoke request's body: never a URL, a log line or an error.
//   Errors name what went wrong in plain words and hold no token, code or secret.

import { createHash, randomBytes } from "node:crypto";
import type { Person, Tokens } from "./people.ts";

/** Why a sign-in stopped, as a short word the sign-in page shows in plain words (never anything from GitHub). */
export type SignInFailure = "cancelled" | "expired" | "busy" | "failed" | "blocked";

/** A sign-in that could not finish. The message is for the server's log and the person; it never holds a secret. */
export class SignInError extends Error {
  readonly reason: SignInFailure;
  constructor(reason: SignInFailure, message: string) {
    super(message);
    this.name = "SignInError";
    this.reason = reason;
  }
}

/** How long a started sign-in may take before its `state` is no good. */
export const STATE_TTL_MS = 10 * 60 * 1000;
/** Started sign-ins kept waiting at once: a cap, so nobody can fill the server's memory by starting many. */
export const MAX_WAITING = 500;

export interface SignInOptions {
  clientId: string;
  clientSecret: string;
  /** This screen's callback, exactly as registered on the App: https://app.youragentors.com/auth/github/callback. */
  callbackUrl: string;
  /** GitHub's website, where people sign in: https://github.com unless a test gives its stand-in. */
  webUrl?: string;
  /** GitHub's API: config.github.apiUrl. */
  apiUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** The headers every request to GitHub's API carries. */
const API_HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "your-agentors" };
/** What a token from GitHub is made of; anything else is not used. */
const TOKEN_TEXT = /^[A-Za-z0-9_.-]{10,512}$/;
/** A GitHub login: letters, digits and dashes, at most 39. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const base64url = (bytes: Buffer) => bytes.toString("base64url");

export function createGitHubSignIn(options: SignInOptions) {
  const webUrl = (options.webUrl ?? "https://github.com").replace(/\/+$/, "");
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = options.now ?? Date.now;
  /** Started sign-ins: the `state`, its PKCE secret and when it started. Kept in memory only, used once. */
  const waiting = new Map<string, { verifier: string; at: number }>();

  function dropOld(): void {
    for (const [state, entry] of waiting) if (entry.at <= now() - STATE_TTL_MS) waiting.delete(state);
  }

  /** Talks to GitHub; a GitHub that cannot be reached is said in plain words, with nothing of the request. */
  async function send(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new SignInError("failed", `GitHub could not be reached to ${what}. Try again in a minute.`);
    }
  }

  /**
   * Revokes one token at GitHub (DELETE /applications/{client_id}/token, signed in with the App's client ID and
   * secret). True when GitHub took it away or it was already gone; false when GitHub could not be asked.
   */
  async function revoke(accessToken: string): Promise<boolean> {
    const basic = Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64");
    try {
      const response = await send(
        `${apiUrl}/applications/${encodeURIComponent(options.clientId)}/token`,
        { method: "DELETE", headers: { ...API_HEADERS, Authorization: `Basic ${basic}`, "Content-Type": "application/json" }, body: JSON.stringify({ access_token: accessToken }) },
        "revoke a token",
      );
      // 404 and 422: the token was already gone or never good.
      return response.status === 204 || response.status === 404 || response.status === 422;
    } catch {
      return false;
    }
  }

  return {
    /**
     * Starts a sign-in: a fresh `state` (for the browser's cookie) and the address of GitHub's sign-in page. Refused
     * when MAX_WAITING sign-ins are already waiting.
     */
    start(): { state: string; url: string } {
      dropOld();
      if (waiting.size >= MAX_WAITING) {
        throw new SignInError("busy", "Too many sign-ins with GitHub are waiting. Try again in a few minutes.");
      }
      const state = base64url(randomBytes(32));
      const verifier = base64url(randomBytes(32));
      waiting.set(state, { verifier, at: now() });
      const query = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.callbackUrl,
        state,
        code_challenge: base64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
        allow_signup: "false",
      });
      return { state, url: `${webUrl}/login/oauth/authorize?${query}` };
    },

    /**
     * Finishes a sign-in from the callback's query and the browser's own state cookie: checks the `state`, swaps the
     * code for the tokens, and asks GitHub who they belong to. Refused, before GitHub is asked anything, when the
     * `state` is missing, unknown, used, older than 10 minutes, or not this browser's.
     */
    async finish(query: URLSearchParams, cookieState: string | undefined): Promise<{ person: Person; tokens: Tokens }> {
      const state = query.get("state") ?? "";
      if (query.get("error") === "access_denied") {
        if (state) waiting.delete(state);
        throw new SignInError("cancelled", "The sign-in with GitHub was cancelled on GitHub.");
      }
      dropOld();
      const entry = state ? waiting.get(state) : undefined;
      // Used up now, whatever happens next: a state is good for one try.
      if (entry) waiting.delete(state);
      if (!entry || !cookieState || cookieState !== state) {
        throw new SignInError("expired", "That sign-in with GitHub was not started here, was used already or is over 10 minutes old. Start again.");
      }
      const code = query.get("code") ?? "";
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) throw new SignInError("failed", "GitHub sent no usable sign-in code back. Start again.");

      // The swap: the code, the PKCE secret and the App's client secret, in the body; JSON back.
      const swapped = await send(
        `${webUrl}/login/oauth/access_token`,
        {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": API_HEADERS["User-Agent"] },
          body: new URLSearchParams({
            client_id: options.clientId,
            client_secret: options.clientSecret,
            code,
            redirect_uri: options.callbackUrl,
            code_verifier: entry.verifier,
          }),
        },
        "finish the sign-in",
      );
      if (!swapped.ok) throw new SignInError("failed", `GitHub answered ${swapped.status} when the sign-in code was swapped for a token.`);
      const reply = (await swapped.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof reply.error === "string") {
        const why: Record<string, string> = {
          bad_verification_code: "the sign-in code was used already or is too old",
          incorrect_client_credentials: "the App's client ID or secret is wrong: check DEVCREW_GITHUB_APP_CLIENT_ID and DEVCREW_GITHUB_APP_CLIENT_SECRET",
          redirect_uri_mismatch: "this screen's callback address is not the one on the App's page on GitHub",
        };
        const known = why[reply.error];
        throw new SignInError(
          reply.error === "bad_verification_code" ? "expired" : "failed",
          `GitHub refused the sign-in: ${known ?? `it said ${/^[a-z_]{1,40}$/.test(reply.error) ? reply.error : "something unexpected"}`}.`,
        );
      }
      const access = typeof reply.access_token === "string" && TOKEN_TEXT.test(reply.access_token) ? reply.access_token : undefined;
      if (!access || String(reply.token_type).toLowerCase() !== "bearer") {
        throw new SignInError("failed", "GitHub's answer held no usable token.");
      }
      const refresh = typeof reply.refresh_token === "string" && TOKEN_TEXT.test(reply.refresh_token) ? reply.refresh_token : undefined;
      const expiresIn = Number(reply.expires_in);
      const refreshExpiresIn = Number(reply.refresh_token_expires_in);
      if (!refresh || !(expiresIn > 0) || !(refreshExpiresIn > 0)) {
        // A token that never expires is not kept (decision D19): it is taken back at once.
        await revoke(access);
        throw new SignInError(
          "failed",
          "GitHub gave a token that never expires. On the App's page on GitHub, keep \"Expire user authorization tokens\" ticked, then sign in again.",
        );
      }
      const at = now();
      const tokens: Tokens = {
        access,
        accessExpiresAt: new Date(at + expiresIn * 1000),
        refresh,
        refreshExpiresAt: new Date(at + refreshExpiresIn * 1000),
      };

      // Who the token belongs to. GitHub's answer is data: only the id, the login and the name are kept, checked.
      const user = await send(`${apiUrl}/user`, { method: "GET", headers: { ...API_HEADERS, Authorization: `Bearer ${access}` } }, "ask who signed in");
      const data = (user.ok ? await user.json().catch(() => ({})) : {}) as Record<string, unknown>;
      const githubId = Number(data.id);
      const login = typeof data.login === "string" && LOGIN.test(data.login) ? data.login : undefined;
      if (!user.ok || !Number.isSafeInteger(githubId) || githubId <= 0 || !login) {
        await revoke(access);
        throw new SignInError("failed", `GitHub did not say who signed in${user.ok ? "" : ` (it answered ${user.status})`}. Try again.`);
      }
      const name = typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim().slice(0, 100) : undefined;
      return { person: { githubId, login, ...(name ? { name } : {}) }, tokens };
    },

    revoke,

    /** How many sign-ins are waiting, for tests. */
    waitingCount: () => (dropOld(), waiting.size),
  };
}

export type GitHubSignIn = ReturnType<typeof createGitHubSignIn>;
