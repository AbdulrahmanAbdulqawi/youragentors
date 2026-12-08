// The database's start-up migration (src/db.ts), step 1 of names unique per owner: on a copy of today's production
// schema and data (the owner's projects, github:37353572's zzpdesk, their runs), every project gets an id and an owner
// and every row that names a project gets its id, without losing anything. Run against a real Postgres: a fresh
// database is made for each run and dropped afterwards. When that Postgres cannot be reached, the tests fail.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { connect, type Db, logRun, migrate, toVector } from "./db.ts";
import { EMBEDDING_DIMS } from "./embed.ts";

const SERVER = "postgres://postgres:postgres@localhost:5432/postgres";
const PERSON = "github:37353572";

const databaseUrl = (name: string) => SERVER.replace(/\/postgres$/, `/${name}`);
const vector = () => toVector(new Array<number>(EMBEDDING_DIMS).fill(0));

/** Makes an empty database on the real Postgres, runs `body` on it, and drops it again. */
const withDatabase = async (body: (db: Db) => Promise<void>) => {
  const admin = connect(SERVER);
  const name = `devcrew_db_test_${randomBytes(6).toString("hex")}`;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const db = connect(databaseUrl(name));
    try {
      await body(db);
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
};

/** The tables that name a project, as production has them before ids (2026-12-02), with its kind of data. */
const buildTodaysProduction = async (db: Db) => {
  await db.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE repos (
      name text PRIMARY KEY, root text NOT NULL, commit_sha text, embedding_model text NOT NULL,
      file_count integer NOT NULL, chunk_count integer NOT NULL, indexed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE chunks (
      id bigserial PRIMARY KEY, repo text NOT NULL REFERENCES repos(name) ON DELETE CASCADE, path text NOT NULL,
      start_line integer NOT NULL, end_line integer NOT NULL, content text NOT NULL,
      embedding vector(${EMBEDDING_DIMS}) NOT NULL
    );
    CREATE TABLE convention_decisions (
      repo text NOT NULL REFERENCES repos(name) ON DELETE CASCADE, key text NOT NULL,
      decision text NOT NULL CHECK (decision IN ('approved', 'rejected')), rule jsonb NOT NULL,
      decided_by text NOT NULL, decided_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (repo, key)
    );
    CREATE TABLE test_boxes (
      repo text NOT NULL REFERENCES repos(name) ON DELETE CASCADE, suite text NOT NULL, image text NOT NULL,
      state text NOT NULL, detail text, commit_sha text, duration_ms integer,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (repo, suite)
    );
    CREATE TABLE step_times (
      id bigserial PRIMARY KEY, kind text NOT NULL, repo text NOT NULL, step text NOT NULL, ms integer NOT NULL,
      at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE runs (
      id bigserial PRIMARY KEY, kind text NOT NULL, repo text, started_at timestamptz NOT NULL DEFAULT now(),
      duration_ms integer NOT NULL, input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0,
      cost_usd numeric(12, 6) NOT NULL DEFAULT 0, ok boolean NOT NULL, detail jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE project_owners (
      name text PRIMARY KEY, owner text NOT NULL CHECK (owner = 'owner' OR owner ~ '^github:[1-9][0-9]*$')
    );

    INSERT INTO repos (name, root, embedding_model, file_count, chunk_count) VALUES
      ('devcrew', '/repos/devcrew', 'm', 1, 1), ('reelhub', '/repos/reelhub', 'm', 1, 0),
      ('zzpdesk', '/repos/zzpdesk', 'm', 1, 1);
    INSERT INTO project_owners (name, owner) VALUES
      ('devcrew', 'owner'), ('zzpdesk', '${PERSON}'), ('gone', 'owner');
    INSERT INTO convention_decisions (repo, key, decision, rule, decided_by) VALUES
      ('devcrew', 'habit:typescript:indentation:2 spaces', 'approved', '{}', 'owner');
    INSERT INTO test_boxes (repo, suite, image, state) VALUES ('zzpdesk', 'node', 'devcrew-box:zzpdesk', 'ready');
    INSERT INTO step_times (kind, repo, step, ms) VALUES ('review', 'zzpdesk', 'read', 10), ('review', 'gone', 'read', 20);
    INSERT INTO runs (kind, repo, duration_ms, ok) VALUES
      ('ask', 'devcrew', 1, true), ('review', 'zzpdesk', 2, true), ('implement', 'zzpdesk', 3, false),
      ('review', 'gone', 4, true), ('test', NULL, 5, true);
  `);
  await db.query(
    `INSERT INTO chunks (repo, path, start_line, end_line, content, embedding) VALUES
       ('devcrew', 'src/db.ts', 1, 2, 'a', $1), ('zzpdesk', 'index.ts', 1, 2, 'b', $1)`,
    [vector()],
  );
};

/** Each project's name with its owner and id. */
const projects = async (db: Db) =>
  (await db.query("SELECT name, owner, id FROM repos ORDER BY name")).rows as { name: string; owner: string; id: string }[];

/** Each run's id, name and project id, in order. */
const runs = async (db: Db) =>
  (await db.query("SELECT id, kind, repo, repo_id FROM runs ORDER BY id")).rows as { id: string; kind: string; repo: string | null; repo_id: string | null }[];

test("the migration keeps every project, owner and run of today's production and gives each project an id", async () => {
  await withDatabase(async (db) => {
    await buildTodaysProduction(db);
    await migrate(db);

    const after = await projects(db);
    assert.deepEqual(after.map((p) => [p.name, p.owner]), [["devcrew", "owner"], ["reelhub", "owner"], ["zzpdesk", PERSON]]);
    assert.ok(after.every((p) => p.id !== null), "every project has an id");
    assert.equal(new Set(after.map((p) => p.id)).size, 3, "the ids are all different");
    const idOf = (name: string) => after.find((p) => p.name === name)?.id ?? null;

    assert.deepEqual(
      (await runs(db)).map((r) => [r.kind, r.repo, r.repo_id]),
      [
        ["ask", "devcrew", idOf("devcrew")],
        ["review", "zzpdesk", idOf("zzpdesk")],
        ["implement", "zzpdesk", idOf("zzpdesk")],
        ["review", "gone", null],
        ["test", null, null],
      ],
    );
    const filled = async (table: string) =>
      (await db.query(`SELECT repo, repo_id FROM ${table} ORDER BY repo`)).rows.map((r) => [r.repo, r.repo_id]);
    assert.deepEqual(await filled("chunks"), [["devcrew", idOf("devcrew")], ["zzpdesk", idOf("zzpdesk")]]);
    assert.deepEqual(await filled("test_boxes"), [["zzpdesk", idOf("zzpdesk")]]);
    assert.deepEqual(await filled("convention_decisions"), [["devcrew", idOf("devcrew")]]);
    assert.deepEqual(await filled("step_times"), [["gone", null], ["zzpdesk", idOf("zzpdesk")]]);
    assert.deepEqual(
      (await db.query("SELECT name, owner FROM project_owners ORDER BY name")).rows.map((r) => [r.name, r.owner]),
      [["devcrew", "owner"], ["gone", "owner"], ["reelhub", "owner"], ["zzpdesk", PERSON]],
      "project_owners is kept, with the removed project's name still reserved",
    );
  });
});

test("a second start changes nothing, and catches up rows written since the first", async () => {
  await withDatabase(async (db) => {
    await buildTodaysProduction(db);
    await migrate(db);
    const projectsBefore = await projects(db);
    const runsBefore = await runs(db);

    await migrate(db);
    assert.deepEqual(await projects(db), projectsBefore);
    assert.deepEqual(await runs(db), runsBefore);

    await db.query(
      "INSERT INTO repos (name, root, embedding_model, file_count, chunk_count) VALUES ('newer', '/repos/newer', 'm', 0, 0)",
    );
    await db.query("INSERT INTO project_owners (name, owner) VALUES ('newer', $1)", [PERSON]);
    await logRun(db, { kind: "ask", repo: "zzpdesk", durationMs: 1, ok: true });
    await logRun(db, { kind: "ask", repo: "newer", durationMs: 1, ok: true });

    await migrate(db);
    const after = await projects(db);
    const newer = after.find((p) => p.name === "newer");
    assert.equal(newer?.owner, PERSON, "a project added since the last start gets its owner from project_owners");
    assert.ok(newer?.id !== null && !projectsBefore.some((p) => p.id === newer?.id), "and an id of its own");
    assert.deepEqual(after.filter((p) => p.name !== "newer"), projectsBefore, "the other projects keep their ids");
    const late = (await runs(db)).slice(runsBefore.length).map((r) => [r.repo, r.repo_id]);
    assert.deepEqual(late, [["zzpdesk", projectsBefore.find((p) => p.name === "zzpdesk")?.id], ["newer", newer?.id]]);
  });
});

test("names stay unique across owners after the migration", async () => {
  await withDatabase(async (db) => {
    await buildTodaysProduction(db);
    await migrate(db);
    await assert.rejects(
      db.query("INSERT INTO repos (name, root, embedding_model, file_count, chunk_count) VALUES ('zzpdesk', '/x', 'm', 0, 0)"),
      /duplicate key/,
    );
  });
});
