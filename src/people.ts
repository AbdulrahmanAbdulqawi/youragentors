// People who sign in with GitHub (decision D19, 2026-11-30), and their GitHub tokens, locked.
//
// A person is known by their numeric GitHub id, never by their login, which can change hands. Their two tokens (the
// 8-hour one and the 6-month refresh token) are kept in the `people` table sealed with AES-256-GCM, under the key in
// config.githubApp.tokenKey (32 bytes, from Coolify's environment, never in the database or the repository). Each
// value has its own random nonce, and the person's id and the column are sealed in with it, so a value copied into
// another row or column will not open. In everyday words: a safe in the database whose key hangs somewhere else.
//
// This is the only file that reads or writes the sealed columns (src/boundaries.test.ts). No token, sealed or not,
// is ever logged, put in an error message or sent to the page.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

/** The settings that hold the key: config.githubApp. Callers pass the whole object, so no other file names the key. */
export type TokenLock = Pick<NonNullable<Config["githubApp"]>, "tokenKey">;

/** A sealed value that could not be opened, or a key that cannot seal. Never holds a token or a sealed value. */
export class SealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealError";
  }
}

/** Which of a person's two tokens a sealed value is: sealed into it, so the two cannot be swapped. */
export type TokenField = "access" | "refresh";

/** The format's name, first in every sealed value, so a new key or cipher can come later beside it. */
const FORMAT = "v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The key as bytes; refuses anything but 32 bytes (config.ts already checks, this keeps a bad caller from sealing). */
function keyBytes(app: TokenLock): Buffer {
  const key = Buffer.from(app.tokenKey, "base64");
  if (key.length !== 32) throw new SealError("The token key must be 32 bytes: check DEVCREW_TOKEN_KEY.");
  return key;
}

/** What is sealed in beside a value: the format, the person and the column. */
const boundTo = (githubId: number, field: TokenField) => Buffer.from(`devcrew-people:${FORMAT}:${githubId}:${field}`, "utf8");

/** Seals one token for one person and column: `v1.<nonce>.<tag>.<ciphertext>`, each part base64url. */
export function seal(app: TokenLock, githubId: number, field: TokenField, token: string): string {
  if (!Number.isSafeInteger(githubId) || githubId <= 0) throw new SealError("A person's GitHub id must be a whole number above 0.");
  if (token === "") throw new SealError("There is no token to seal.");
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(app), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(boundTo(githubId, field));
  const sealed = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [FORMAT, nonce.toString("base64url"), cipher.getAuthTag().toString("base64url"), sealed.toString("base64url")].join(".");
}

/**
 * Opens a sealed token, for the person and column it was sealed for. Fails loudly, never returning a guess, when the
 * value was changed, belongs to another person or column, or was sealed with another key.
 */
export function open(app: TokenLock, githubId: number, field: TokenField, sealed: string): string {
  const parts = sealed.split(".");
  const [nonce, tag, body] = parts.slice(1).map((part) => Buffer.from(part, "base64url"));
  if (parts.length !== 4 || parts[0] !== FORMAT || nonce!.length !== NONCE_BYTES || tag!.length !== TAG_BYTES) {
    throw new SealError(`A sealed GitHub token of person ${githubId} is not in the ${FORMAT} format.`);
  }
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(app), nonce!, { authTagLength: TAG_BYTES });
  decipher.setAAD(boundTo(githubId, field));
  decipher.setAuthTag(tag!);
  try {
    return Buffer.concat([decipher.update(body!), decipher.final()]).toString("utf8");
  } catch {
    // The cause is one of these, and GCM cannot tell which: say all of them, and nothing of the value.
    throw new SealError(
      `The ${field} token of person ${githubId} would not open: it was changed, belongs to another person or column, or was sealed with another DEVCREW_TOKEN_KEY. They must sign in with GitHub again.`,
    );
  }
}

/**
 * Who a session belongs to (decision D19): the owner, who signed in with the password (or the local screen, which has
 * none), or a person, who signed in with GitHub and is known by their numeric GitHub id.
 */
export type Who = { readonly kind: "owner" } | { readonly kind: "person"; readonly githubId: number; readonly login: string };
export const OWNER: Who = Object.freeze({ kind: "owner" });

/** Whose a thing is, as it is stored (G5): "owner", or "github:<id>" for a person. */
export const ownerKey = (who: Who): string => (who.kind === "owner" ? "owner" : `github:${who.githubId}`);

/** A project name another person has, or the owner has: a new project cannot take it. */
export class ProjectTaken extends Error {
  constructor(name: string) {
    super(`The project name "${name}" is taken. Pick another name.`);
    this.name = "ProjectTaken";
  }
}

/**
 * Every claimed project name and whose it is (G5). A name not in it is the owner's: every project, question, review and
 * proposal from before sign-in with GitHub.
 */
export async function projectOwners(db: Db): Promise<Map<string, string>> {
  const { rows } = await db.query("SELECT name, owner FROM project_owners");
  return new Map((rows as { name: string; owner: string }[]).map((r) => [r.name, r.owner]));
}

/** Whose a project name is, from projectOwners: the key it was claimed with, else the owner's. */
export const ownerOfProject = (owners: ReadonlyMap<string, string>, name: string): string => owners.get(name) ?? "owner";

/**
 * Claims a project name for `who` when a project is added (G5). A name is whoever's claimed it first, and stays theirs
 * after the project is removed, so a later project of that name never sees the earlier one's questions, reviews or
 * proposals. A name already used without a claim (a project, a run in the log, from before) is the owner's. Refused,
 * with ProjectTaken, when the name is someone else's.
 */
export async function claimProject(db: Db, name: string, who: Who): Promise<void> {
  const key = ownerKey(who);
  await db.query(
    `INSERT INTO project_owners (name, owner)
     SELECT $1, CASE WHEN EXISTS (SELECT 1 FROM repos WHERE name = $1) OR EXISTS (SELECT 1 FROM runs WHERE repo = $1) THEN 'owner' ELSE $2 END
     ON CONFLICT (name) DO NOTHING`,
    [name, key],
  );
  const { rows } = await db.query("SELECT owner FROM project_owners WHERE name = $1", [name]);
  if (((rows[0] as { owner?: string } | undefined)?.owner ?? "owner") !== key) throw new ProjectTaken(name);
}

/**
 * Whether a project's tests may run in test boxes on this server (decision D19, G-D3): the owner's projects, and those
 * of people the owner ticked trusted and has not blocked. Building a box runs the project's own build files with the
 * internet on, inside the Docker that runs privileged, so nobody else's project gets one.
 */
export async function mayUseTestBoxes(db: Db, project: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT po.owner, p.trusted, p.blocked FROM project_owners po
       LEFT JOIN people p ON po.owner = 'github:' || p.github_id::text
      WHERE po.name = $1`,
    [project],
  );
  const row = rows[0] as { owner: string; trusted: boolean | null; blocked: boolean | null } | undefined;
  if (!row || row.owner === "owner") return true;
  return row.trusted === true && row.blocked !== true;
}

/** Who a person is on GitHub, from GitHub's own answer about them: data, shown as text only. */
export interface Person {
  githubId: number;
  login: string;
  name?: string;
}

/** A person's two GitHub tokens, open, and when each ends. Kept only in memory, only as long as a call needs them. */
export interface Tokens {
  access: string;
  accessExpiresAt: Date;
  refresh: string;
  refreshExpiresAt: Date;
}

/**
 * Keeps a person and their new tokens, sealed, replacing the older ones; adds the person on their first sign-in. The
 * owner's marks (blocked, trusted) are left as they are, and a person added now is neither.
 */
export async function saveTokens(db: Db, app: TokenLock, person: Person, tokens: Tokens): Promise<void> {
  const id = person.githubId;
  await db.query(
    `INSERT INTO people (github_id, login, name, access_token_sealed, access_expires_at, refresh_token_sealed, refresh_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (github_id) DO UPDATE SET
       login = EXCLUDED.login, name = EXCLUDED.name,
       access_token_sealed = EXCLUDED.access_token_sealed, access_expires_at = EXCLUDED.access_expires_at,
       refresh_token_sealed = EXCLUDED.refresh_token_sealed, refresh_expires_at = EXCLUDED.refresh_expires_at,
       needs_sign_in = false, last_signed_in_at = now()`,
    [
      id,
      person.login,
      person.name ?? null,
      seal(app, id, "access", tokens.access),
      tokens.accessExpiresAt,
      seal(app, id, "refresh", tokens.refresh),
      tokens.refreshExpiresAt,
    ],
  );
}

/**
 * Replaces a person's tokens after a refresh, sealed. Only while they are still kept and the person is not blocked: a
 * refresh that finishes after a sign-out everywhere or a block brings nothing back. True when they were replaced.
 */
export async function replaceTokens(db: Db, app: TokenLock, githubId: number, tokens: Tokens): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE people SET access_token_sealed = $2, access_expires_at = $3, refresh_token_sealed = $4, refresh_expires_at = $5
      WHERE github_id = $1 AND access_token_sealed IS NOT NULL AND NOT needs_sign_in AND NOT blocked`,
    [githubId, seal(app, githubId, "access", tokens.access), tokens.accessExpiresAt, seal(app, githubId, "refresh", tokens.refresh), tokens.refreshExpiresAt],
  );
  return (rowCount ?? 0) > 0;
}

/** Sets or clears the owner's Trusted tick on a person (decision D19, G-D3): trusted people's projects get test boxes. */
export async function setTrusted(db: Db, githubId: number, trusted: boolean): Promise<boolean> {
  const { rowCount } = await db.query("UPDATE people SET trusted = $2 WHERE github_id = $1", [githubId, trusted]);
  return (rowCount ?? 0) > 0;
}

/** A person's own marks, for their own page: trusted (their tests run here), and blocked. */
export async function personMarks(db: Db, githubId: number): Promise<{ trusted: boolean; blocked: boolean }> {
  const { rows } = await db.query("SELECT trusted, blocked FROM people WHERE github_id = $1", [githubId]);
  const row = rows[0] as { trusted?: boolean; blocked?: boolean } | undefined;
  return { trusted: row?.trusted === true, blocked: row?.blocked === true };
}

/** Everyone who has signed in with GitHub, for the owner's People on Settings: never a token, only who and the marks. */
export async function listPeople(db: Db): Promise<{ githubId: number; login: string; name: string | null; lastSignedInAt: string; trusted: boolean; blocked: boolean; signedIn: boolean }[]> {
  const { rows } = await db.query(
    `SELECT github_id, login, name, last_signed_in_at, trusted, blocked, (access_token_sealed IS NOT NULL) AS signed_in
       FROM people ORDER BY last_signed_in_at DESC`,
  );
  return (rows as { github_id: string | number; login: string; name: string | null; last_signed_in_at: Date | string; trusted: boolean; blocked: boolean; signed_in: boolean }[]).map((r) => ({
    githubId: Number(r.github_id),
    login: r.login,
    name: r.name,
    lastSignedInAt: new Date(r.last_signed_in_at).toISOString(),
    trusted: r.trusted === true,
    blocked: r.blocked === true,
    signedIn: r.signed_in === true,
  }));
}

/** Sets or clears the owner's Block on a person (decision D19). False when no such person has signed in. */
export async function setBlocked(db: Db, githubId: number, blocked: boolean): Promise<boolean> {
  const { rowCount } = await db.query("UPDATE people SET blocked = $2 WHERE github_id = $1", [githubId, blocked]);
  return (rowCount ?? 0) > 0;
}

/** Whether the owner blocked this person on Settings (decision D19): a blocked person cannot sign in. */
export async function isBlocked(db: Db, githubId: number): Promise<boolean> {
  const { rows } = await db.query("SELECT blocked FROM people WHERE github_id = $1", [githubId]);
  return (rows[0] as { blocked?: boolean } | undefined)?.blocked === true;
}

/** A person's tokens, opened; undefined when none are kept (never signed in, forgotten, or must sign in again). */
export async function readTokens(db: Db, app: TokenLock, githubId: number): Promise<Tokens | undefined> {
  const { rows } = await db.query(
    `SELECT access_token_sealed, access_expires_at, refresh_token_sealed, refresh_expires_at
       FROM people WHERE github_id = $1 AND NOT needs_sign_in AND access_token_sealed IS NOT NULL`,
    [githubId],
  );
  const row = rows[0] as
    | { access_token_sealed: string; access_expires_at: Date | string; refresh_token_sealed: string; refresh_expires_at: Date | string }
    | undefined;
  if (!row) return undefined;
  return {
    access: open(app, githubId, "access", row.access_token_sealed),
    accessExpiresAt: new Date(row.access_expires_at),
    refresh: open(app, githubId, "refresh", row.refresh_token_sealed),
    refreshExpiresAt: new Date(row.refresh_expires_at),
  };
}

/**
 * Deletes a person's tokens, and marks that they must sign in with GitHub again: on sign-out everywhere, a block, or a
 * refresh GitHub refused. The person and the owner's marks stay.
 */
export async function forgetTokens(db: Db, githubId: number): Promise<void> {
  await db.query(
    `UPDATE people SET access_token_sealed = NULL, access_expires_at = NULL, refresh_token_sealed = NULL, refresh_expires_at = NULL,
            needs_sign_in = true
      WHERE github_id = $1`,
    [githubId],
  );
}
