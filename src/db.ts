// Postgres + pgvector access. Plain SQL through `pg`; no ORM.

import pg from "pg";
import { EMBEDDING_DIMS } from "./embed.ts";

export type Db = pg.Pool;

export function connect(databaseUrl: string): Db {
  return new pg.Pool({ connectionString: databaseUrl, max: 4 });
}

/** Creates the tables if they are missing. Safe to run on every start. */
export async function migrate(db: Db): Promise<void> {
  await db.query(`
    CREATE EXTENSION IF NOT EXISTS vector;

    CREATE TABLE IF NOT EXISTS repos (
      name            text PRIMARY KEY,
      root            text NOT NULL,
      commit_sha      text,
      embedding_model text NOT NULL,
      file_count      integer NOT NULL,
      chunk_count     integer NOT NULL,
      indexed_at      timestamptz NOT NULL DEFAULT now()
    );

    -- No vector index on purpose: a repository is a few thousand chunks, an
    -- exact scan is fast at that size and always returns the true nearest.
    CREATE TABLE IF NOT EXISTS chunks (
      id         bigserial PRIMARY KEY,
      repo       text NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
      path       text NOT NULL,
      start_line integer NOT NULL,
      end_line   integer NOT NULL,
      content    text NOT NULL,
      embedding  vector(${EMBEDDING_DIMS}) NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chunks_repo_idx ON chunks (repo);

    -- Added for incremental indexing. A NULL file_hash or index_version marks
    -- rows written before it, which the next index run replaces.
    ALTER TABLE chunks ADD COLUMN IF NOT EXISTS file_hash text;
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS index_version integer;
    CREATE INDEX IF NOT EXISTS chunks_repo_path_idx ON chunks (repo, path);

    -- v3 (decision D1): the test sandbox's image and command for a project,
    -- set by a person, never read from the repository. NULL: no tests are run.
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS test_image text;
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS test_command jsonb;
    -- v5 (decision D14): the test suites found when the project was last scanned
    -- ({ commit, suites, notes }). NULL: not looked for yet.
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS detected_tests jsonb;
    -- The project's way (W2): how the project writes code when it was last indexed, layers 1 and 2
    -- ({ commit, habits, settings, rulesFiles, areas }). NULL: not measured yet.
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS conventions jsonb;
    -- The project's way (W3): the rules reader's last good reading and, when the latest did not happen, why
    -- ({ reading, notRead }). NULL: never read.
    ALTER TABLE repos ADD COLUMN IF NOT EXISTS conventions_reading jsonb;
    -- The project's way (W6): a person's decision on each suggested rule, kept under the rule's key (a habit's
    -- language, name and value, or a hash of a reader's rule's exact sentence) with the rule as it was when decided.
    -- decided_by is whose decision it was: "owner" or "github:<id>" (D19).
    CREATE TABLE IF NOT EXISTS convention_decisions (
      repo       text NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
      key        text NOT NULL,
      decision   text NOT NULL CHECK (decision IN ('approved', 'rejected')),
      rule       jsonb NOT NULL,
      decided_by text NOT NULL,
      decided_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (repo, key)
    );

    -- v5 (decision D14): one test box (a Docker image DevCrew built from its own
    -- recipe) per suite found. state: building, ready or failed; detail: the end of
    -- the build log when it failed.
    CREATE TABLE IF NOT EXISTS test_boxes (
      repo        text NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
      suite       text NOT NULL,
      image       text NOT NULL,
      state       text NOT NULL,
      detail      text,
      commit_sha  text,
      duration_ms integer,
      updated_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (repo, suite)
    );
    -- DevCrew's recipe the box was built from (a fingerprint): a box from an older recipe is out of date.
    ALTER TABLE test_boxes ADD COLUMN IF NOT EXISTS recipe_hash text;

    -- How long each step of a finished job took (src/progress.ts): the next job's progress bar is estimated from it.
    CREATE TABLE IF NOT EXISTS step_times (
      id      bigserial PRIMARY KEY,
      kind    text NOT NULL,
      repo    text NOT NULL,
      step    text NOT NULL,
      ms      integer NOT NULL,
      at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS step_times_kind ON step_times (kind, id DESC);

    -- One row per command run: the audit log and the basis of the monthly cap.
    CREATE TABLE IF NOT EXISTS runs (
      id            bigserial PRIMARY KEY,
      kind          text NOT NULL,
      repo          text,
      started_at    timestamptz NOT NULL DEFAULT now(),
      duration_ms   integer NOT NULL,
      input_tokens  integer NOT NULL DEFAULT 0,
      output_tokens integer NOT NULL DEFAULT 0,
      cost_usd      numeric(12, 6) NOT NULL DEFAULT 0,
      ok            boolean NOT NULL,
      detail        jsonb NOT NULL DEFAULT '{}'
    );

    -- Runs logged before every kind recorded its project (plans and spec drafts, until 2026-11-22): their project
    -- is found from the folder they ran in. Runs in no project's folder (DevCrew's own test runs) stay without one.
    UPDATE runs SET repo = repos.name FROM repos
     WHERE runs.repo IS NULL AND runs.detail->>'repoRoot' = repos.root;

    -- The old code's test results (src/test-run.ts, 2026-11-22): the same commit in the same box gives the same
    -- result, so each is run once and kept here. The key names the commit and everything about the box.
    CREATE TABLE IF NOT EXISTS base_runs (
      key     text PRIMARY KEY,
      summary jsonb NOT NULL,
      at      timestamptz NOT NULL DEFAULT now()
    );

    -- A long run's saved steps (src/checkpoint.ts, 2026-11-22): the change written, checked and reviewed, and each
    -- round once tested, so a run that is cut off can carry on from its last step instead of starting again.
    CREATE TABLE IF NOT EXISTS checkpoints (
      key  text PRIMARY KEY,
      data jsonb NOT NULL,
      at   timestamptz NOT NULL DEFAULT now()
    );
    -- Kept a month, like the screen's jobs: a run older than that is not carried on.
    DELETE FROM checkpoints WHERE at < now() - interval '30 days';

    -- What the person decided about each finding of a review, from the screen.
    -- One row per reviewed line; deciding again replaces the row.
    CREATE TABLE IF NOT EXISTS review_decisions (
      run_id     bigint NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      file       text NOT NULL,
      line       integer NOT NULL,
      choice     text NOT NULL,
      decided_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (run_id, file, line)
    );

    -- People who sign in with GitHub (decision D19, src/people.ts): known by their numeric GitHub id, never by their
    -- login, which can change hands. Their two GitHub tokens are sealed (AES-256-GCM, the key in Coolify's
    -- environment, never here), both kept or both gone; only src/people.ts reads or writes them. blocked and trusted
    -- are the owner's marks on Settings: blocked cannot sign in, trusted gets test boxes.
    CREATE TABLE IF NOT EXISTS people (
      github_id            bigint PRIMARY KEY CHECK (github_id > 0),
      login                text NOT NULL,
      name                 text,
      access_token_sealed  text,
      access_expires_at    timestamptz,
      refresh_token_sealed text,
      refresh_expires_at   timestamptz,
      needs_sign_in        boolean NOT NULL DEFAULT false,
      blocked              boolean NOT NULL DEFAULT false,
      trusted              boolean NOT NULL DEFAULT false,
      first_signed_in_at   timestamptz NOT NULL DEFAULT now(),
      last_signed_in_at    timestamptz NOT NULL DEFAULT now(),
      CHECK ((access_token_sealed IS NULL) = (refresh_token_sealed IS NULL)),
      CHECK (access_token_sealed IS NULL OR access_token_sealed LIKE 'v1.%'),
      CHECK (refresh_token_sealed IS NULL OR refresh_token_sealed LIKE 'v1.%')
    );

    -- Whose each project name is (decision D19, G5): "owner" or "github:<id>". Kept after a project is removed, so a
    -- later project of the same name never sees the earlier one's questions, reviews or proposals. Every name used
    -- before is the owner's.
    CREATE TABLE IF NOT EXISTS project_owners (
      name  text PRIMARY KEY,
      owner text NOT NULL CHECK (owner = 'owner' OR owner ~ '^github:[1-9][0-9]*$')
    );
    INSERT INTO project_owners (name, owner) SELECT name, 'owner' FROM repos ON CONFLICT (name) DO NOTHING;
    INSERT INTO project_owners (name, owner) SELECT DISTINCT repo, 'owner' FROM runs WHERE repo IS NOT NULL ON CONFLICT (name) DO NOTHING;

    -- Limits the owner changed on the Settings page (2026-12-02, src/setting-overrides.ts): they win over .env and the
    -- environment (Coolify's settings included), so every limit can be changed on the online screen. Taking a row
    -- away lets .env, the environment or the default apply again.
    CREATE TABLE IF NOT EXISTS setting_overrides (
      key    text PRIMARY KEY CHECK (key ~ '^DEVCREW_[A-Z_]+$'),
      value  text NOT NULL,
      set_by text NOT NULL,
      set_at timestamptz NOT NULL DEFAULT now()
    );

    -- What each model call made for a person who signed in with GitHub cost (decision D19, G6, src/person-money.ts):
    -- their own monthly cap and the people's share of the screen's month are counted from it. The run log still has
    -- every call too, so the screen's monthly cap counts everyone.
    CREATE TABLE IF NOT EXISTS person_spend (
      id       bigserial PRIMARY KEY,
      owner    text NOT NULL CHECK (owner ~ '^github:[1-9][0-9]*$'),
      at       timestamptz NOT NULL DEFAULT now(),
      cost_usd numeric(12, 6) NOT NULL CHECK (cost_usd > 0)
    );
    CREATE INDEX IF NOT EXISTS person_spend_at ON person_spend (at);

    -- The learning section's skills (Mentor v1, item M9): one row per skill a learner proved in a lesson, with its
    -- proof. A skill without proof cannot be kept: the proof is required, and src/skills.ts adds none without one.
    CREATE TABLE IF NOT EXISTS learner_skills (
      learner    text NOT NULL,
      skill      text NOT NULL,
      lesson_id  text NOT NULL,
      proof_kind text NOT NULL CHECK (proof_kind IN ('exercise', 'understanding')),
      proof      text NOT NULL CHECK (length(proof) > 0),
      at         timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (learner, skill, lesson_id)
    );
  `);

  // Ids beside the names (step 1 of names unique per owner, 2026-12-02): each project gets a stable id and an owner
  // (from project_owners, "owner" when it has none), and the rows that point at a project by name get its id too.
  // Nothing reads these yet: names stay the identity and globally unique, and the foreign keys stay on repos(name).
  // Every start fills only what is still missing, so a second start changes nothing, rows written since the last
  // start are caught up, and a start cut off halfway leaves nothing behind (one transaction). Runs and step times
  // of a project that no longer exists keep their name and a NULL repo_id.
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      SELECT pg_advisory_xact_lock(hashtext('devcrew: repo ids'));

      CREATE SEQUENCE IF NOT EXISTS repos_id_seq;
      ALTER TABLE repos ADD COLUMN IF NOT EXISTS id bigint;
      ALTER SEQUENCE repos_id_seq OWNED BY repos.id;
      ALTER TABLE repos ALTER COLUMN id SET DEFAULT nextval('repos_id_seq');
      UPDATE repos SET id = nextval('repos_id_seq') WHERE id IS NULL;
      ALTER TABLE repos ALTER COLUMN id SET NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS repos_id_key ON repos (id);

      ALTER TABLE repos ADD COLUMN IF NOT EXISTS owner text;
      UPDATE repos SET owner = COALESCE((SELECT po.owner FROM project_owners po WHERE po.name = repos.name), 'owner')
       WHERE owner IS NULL;

      ALTER TABLE chunks ADD COLUMN IF NOT EXISTS repo_id bigint;
      ALTER TABLE test_boxes ADD COLUMN IF NOT EXISTS repo_id bigint;
      ALTER TABLE convention_decisions ADD COLUMN IF NOT EXISTS repo_id bigint;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS repo_id bigint;
      ALTER TABLE step_times ADD COLUMN IF NOT EXISTS repo_id bigint;

      UPDATE chunks SET repo_id = repos.id FROM repos WHERE chunks.repo_id IS NULL AND chunks.repo = repos.name;
      UPDATE test_boxes SET repo_id = repos.id FROM repos WHERE test_boxes.repo_id IS NULL AND test_boxes.repo = repos.name;
      UPDATE convention_decisions SET repo_id = repos.id FROM repos
       WHERE convention_decisions.repo_id IS NULL AND convention_decisions.repo = repos.name;
      UPDATE runs SET repo_id = repos.id FROM repos WHERE runs.repo_id IS NULL AND runs.repo = repos.name;
      UPDATE step_times SET repo_id = repos.id FROM repos WHERE step_times.repo_id IS NULL AND step_times.repo = repos.name;
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface RunRecord {
  kind: string;
  /**
   * The project the run was for, so spending can be counted per project (History). Required, so no new kind of run
   * can leave it out by accident; undefined only for runs that belong to no project (DevCrew's own test runs).
   */
  repo: string | undefined;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  ok: boolean;
  detail?: Record<string, unknown>;
}

export async function logRun(db: Db, run: RunRecord): Promise<void> {
  await db.query(
    // New runs carry their project's id beside its name (step 2 of names unique per owner).
    `INSERT INTO runs (kind, repo, repo_id, duration_ms, input_tokens, output_tokens, cost_usd, ok, detail)
     VALUES ($1, $2, (SELECT id FROM repos WHERE name = $2), $3, $4, $5, $6, $7, $8)`,
    [
      run.kind,
      run.repo ?? null,
      Math.round(run.durationMs),
      run.inputTokens ?? 0,
      run.outputTokens ?? 0,
      run.costUsd ?? 0,
      run.ok,
      JSON.stringify(run.detail ?? {}),
    ],
  );
}

/**
 * A long run's row, written when it starts and kept up to date as it spends (2026-11-22): a run that is cut off
 * (a restart, a crash, a sleeping computer) still counts everything it spent towards the monthly cap. Returns its id.
 */
export async function startRun(db: Db, run: Pick<RunRecord, "kind" | "repo" | "detail">): Promise<number> {
  const { rows } = await db.query(
    `INSERT INTO runs (kind, repo, repo_id, duration_ms, ok, detail)
     VALUES ($1, $2, (SELECT id FROM repos WHERE name = $2), 0, false, $3) RETURNING id`,
    [run.kind, run.repo ?? null, JSON.stringify({ status: "running", ...run.detail })],
  );
  return Number(rows[0].id);
}

/** Updates a started run: what it has spent so far, and once it ends, how it went (`ok`, `detail`). */
export async function updateRun(
  db: Db,
  id: number,
  run: Pick<RunRecord, "durationMs" | "inputTokens" | "outputTokens" | "costUsd"> & { ok?: boolean; detail?: Record<string, unknown> },
): Promise<void> {
  await db.query(
    `UPDATE runs SET duration_ms = $2, input_tokens = $3, output_tokens = $4, cost_usd = $5,
            ok = COALESCE($6, ok), detail = COALESCE($7::jsonb, detail)
      WHERE id = $1`,
    [id, Math.round(run.durationMs), run.inputTokens ?? 0, run.outputTokens ?? 0, run.costUsd ?? 0, run.ok ?? null, run.detail ? JSON.stringify(run.detail) : null],
  );
}

/** A long run's saved steps (src/checkpoint.ts), by key; undefined when none. */
export async function readCheckpoint(db: Db, key: string): Promise<unknown> {
  const { rows } = await db.query("SELECT data FROM checkpoints WHERE key = $1", [key]);
  return rows[0]?.data;
}

/**
 * What an implement run's saved steps are, without reading them whole (they hold every file of the change): the spec
 * and base they are for, the stage and round, whether the run was done, and when they were saved. Undefined when none.
 */
export async function checkpointInfo(db: Db, key: string): Promise<{ spec: string; baseCommit: string; stage: string; round: number; done: boolean; at: Date } | undefined> {
  const { rows } = await db.query(
    "SELECT data->>'spec' AS spec, data->>'baseCommit' AS base, data->>'stage' AS stage, data->>'round' AS round, data->>'done' AS done, at FROM checkpoints WHERE key = $1",
    [key],
  );
  const row = rows[0];
  if (!row || typeof row.spec !== "string" || typeof row.base !== "string") return undefined;
  return { spec: row.spec, baseCommit: row.base, stage: String(row.stage), round: Number(row.round), done: row.done === "true", at: row.at };
}

/** Saves a long run's steps under its key, replacing what was there. */
export async function writeCheckpoint(db: Db, key: string, data: unknown): Promise<void> {
  await db.query(
    "INSERT INTO checkpoints (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, at = now()",
    [key, JSON.stringify(data)],
  );
}

/** pgvector's text format for a vector. */
export const toVector = (values: number[]): string => `[${values.join(",")}]`;
