import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "./db.ts";
import { forgetTokens, open, readTokens, saveTokens, seal, SealError, type Tokens } from "./people.ts";

// Made-up keys and tokens: nothing here is a real secret.
const app = { tokenKey: Buffer.alloc(32, 7).toString("base64") };
const otherKey = { tokenKey: Buffer.alloc(32, 8).toString("base64") };
const access = "ghu_FAKEaccessTOKEN0000000000000000001";
const refresh = "ghr_FAKErefreshTOKEN000000000000000000000000000000000000000000000000002";

/** Whether a text holds a token in any form someone could read it back from. */
const holds = (text: string, token: string) =>
  [token, Buffer.from(token).toString("base64"), Buffer.from(token).toString("base64url"), Buffer.from(token).toString("hex")].some((form) => text.includes(form));

/** One letter of a base64url part changed, so its bytes change. */
function changeLetter(sealed: string, part: number): string {
  const parts = sealed.split(".");
  const text = parts[part]!;
  parts[part] = (text[0] === "A" ? "B" : "A") + text.slice(1);
  return parts.join(".");
}

/** Checks that opening fails with a SealError that names neither the token nor the sealed value. */
function refused(attempt: () => unknown, sealed: string, why: string): void {
  assert.throws(
    attempt,
    (error: unknown) => {
      assert.ok(error instanceof SealError, `${why}: a SealError, not ${String(error)}`);
      assert.ok(!holds(error.message, access) && !holds(error.message, refresh), `${why}: no token in the message`);
      assert.ok(!error.message.includes(sealed.split(".")[3]!), `${why}: no sealed value in the message`);
      return true;
    },
    why,
  );
}

test("a sealed token opens again, for its own person and column, and shows nothing of itself", () => {
  const sealed = seal(app, 42, "access", access);
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
  assert.equal(open(app, 42, "access", sealed), access);
  assert.ok(!holds(sealed, access), "the sealed value does not hold the token in any readable form");
  // A new nonce each time: the same token sealed twice looks different, so equal tokens cannot be spotted.
  assert.notEqual(seal(app, 42, "access", access), sealed);
  assert.equal(open(app, 42, "refresh", seal(app, 42, "refresh", refresh)), refresh);
});

test("a changed byte, another person, the other column or another key never opens, and says so loudly", () => {
  const sealed = seal(app, 42, "access", access);
  for (const part of [1, 2, 3]) refused(() => open(app, 42, "access", changeLetter(sealed, part)), sealed, `part ${part} changed`);
  refused(() => open(app, 43, "access", sealed), sealed, "moved to another person");
  refused(() => open(app, 42, "refresh", sealed), sealed, "moved to the refresh column");
  refused(() => open(otherKey, 42, "access", sealed), sealed, "another key");
  // Not a sealed value at all: a plain token, another format, parts missing or cut.
  for (const bad of [access, `v2.${sealed.slice(3)}`, sealed.split(".").slice(0, 3).join("."), `${sealed}.extra`, sealed.slice(0, -4), ""]) {
    refused(() => open(app, 42, "access", bad), sealed, `not sealed: ${bad.slice(0, 12)}`);
  }
  // A key that is not 32 bytes, an id that is not a GitHub id, nothing to seal.
  assert.throws(() => seal({ tokenKey: Buffer.alloc(16).toString("base64") }, 42, "access", access), /must be 32 bytes/);
  assert.throws(() => open({ tokenKey: "" }, 42, "access", sealed), /must be 32 bytes/);
  for (const id of [0, -1, 1.5, Number.NaN]) assert.throws(() => seal(app, id, "access", access), SealError, String(id));
  assert.throws(() => seal(app, 42, "access", ""), /no token to seal/);
});

/**
 * A stand-in for the people table, enough for src/people.ts's three queries. It keeps exactly what the query sends,
 * so a test can look at the raw row.
 */
function fakePeople() {
  const rows = new Map<number, Record<string, unknown>>();
  const db = {
    query: async (sql: string, params: unknown[]) => {
      const id = Number(params[0]);
      if (sql.includes("INSERT INTO people")) {
        const before = rows.get(id) ?? { blocked: false, trusted: false };
        const [, login, name, accessSealed, accessExpires, refreshSealed, refreshExpires] = params;
        rows.set(id, {
          ...before,
          github_id: id,
          login,
          name,
          access_token_sealed: accessSealed,
          access_expires_at: accessExpires,
          refresh_token_sealed: refreshSealed,
          refresh_expires_at: refreshExpires,
          needs_sign_in: false,
        });
        return { rows: [] };
      }
      if (sql.includes("SELECT") && sql.includes("FROM people")) {
        const row = rows.get(id);
        return { rows: row && !row.needs_sign_in && row.access_token_sealed !== null ? [row] : [] };
      }
      if (sql.includes("UPDATE people SET access_token_sealed = NULL")) {
        const row = rows.get(id);
        if (row) Object.assign(row, { access_token_sealed: null, access_expires_at: null, refresh_token_sealed: null, refresh_expires_at: null, needs_sign_in: true });
        return { rows: [] };
      }
      throw new Error(`The stand-in does not know this query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Db;
  return { db, rows };
}

const tokens: Tokens = {
  access,
  accessExpiresAt: new Date("2026-11-30T20:00:00Z"),
  refresh,
  refreshExpiresAt: new Date("2027-05-30T12:00:00Z"),
};

test("a person's tokens are kept sealed: the row holds no token, they come back open, and forgetting them is final", async () => {
  const { db, rows } = fakePeople();
  await saveTokens(db, app, { githubId: 42, login: "octo-person", name: "Octo Person" }, tokens);

  const raw = JSON.stringify(rows.get(42));
  assert.ok(!holds(raw, access) && !holds(raw, refresh), "the stored row holds no token in any readable form");
  assert.match(String(rows.get(42)!.access_token_sealed), /^v1\./);
  assert.deepEqual(await readTokens(db, app, 42), tokens);
  assert.equal(await readTokens(db, app, 7), undefined, "someone never seen has none");

  // Signing in again replaces both tokens and keeps the owner's marks.
  rows.get(42)!.trusted = true;
  const newer = { ...tokens, access: `${access}x`, refresh: `${refresh}y` };
  await saveTokens(db, app, { githubId: 42, login: "octo-renamed" }, newer);
  assert.deepEqual(await readTokens(db, app, 42), newer);
  assert.equal(rows.get(42)!.trusted, true);
  assert.equal(rows.get(42)!.login, "octo-renamed");

  // Values swapped in the database, between the columns or onto another person, do not open.
  const other = { ...rows.get(42)!, github_id: 43 };
  rows.set(43, other);
  await assert.rejects(readTokens(db, app, 43), SealError, "person 42's tokens copied onto person 43");
  const row = rows.get(42)!;
  [row.access_token_sealed, row.refresh_token_sealed] = [row.refresh_token_sealed, row.access_token_sealed];
  await assert.rejects(readTokens(db, app, 42), SealError, "the two columns swapped");
  await assert.rejects(readTokens(db, otherKey, 43), SealError, "another key");

  // Forgotten: nothing left to open, and the person must sign in again.
  await forgetTokens(db, 42);
  assert.equal(await readTokens(db, app, 42), undefined);
  assert.equal(rows.get(42)!.needs_sign_in, true);
  assert.equal(rows.get(42)!.access_token_sealed, null);
  assert.equal(rows.get(42)!.trusted, true, "the owner's marks stay");
});
