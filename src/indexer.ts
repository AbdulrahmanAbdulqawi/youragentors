// The index command: chunk a local git repository and store the chunks with
// their embeddings in pgvector.
//
// Indexing is incremental. Each file's content hash is stored with its chunks;
// on the next run only files whose hash changed are chunked and embedded
// again, and chunks of files that are gone are removed. Embedding is the slow
// part (about 22 chunks per second), so this turns a 25-minute run on a large
// repository into seconds when little has changed. The changes are applied in
// one transaction, so readers never see a half-updated repository.

import { createHash } from "node:crypto";
import { chunkText } from "./chunk.ts";
import type { Config } from "./config.ts";
import { buildProfile, describeProfile, languageOf, type MeasuredFile, type ProjectProfile } from "./conventions.ts";
import { type Db, logRun, toVector } from "./db.ts";
import { describeSuite, detectTests, type TestDetection } from "./detect-tests.ts";
import type { Embedder } from "./embed.ts";
import { readRepo, readTextFile, type SkipReason } from "./repo.ts";

/**
 * Bump when chunking or the embedded text changes shape, so that every
 * repository is re-indexed in full on its next run.
 */
export const INDEX_VERSION = 2;

export interface IndexResult {
  repo: string;
  commit: string | undefined;
  /** Text files now in the index. */
  files: number;
  skipped: Partial<Record<SkipReason, number>>;
  /** Chunks now in the index. */
  chunks: number;
  /** Files chunked and embedded in this run: new or changed. */
  filesIndexed: number;
  filesUnchanged: number;
  /** Files whose chunks were dropped: deleted from the repository, or now skipped. */
  filesRemoved: number;
  chunksEmbedded: number;
  /** Why everything was re-indexed, when it was. */
  fullReason?: string;
  /** The test suites found in this scan (v5, E1). */
  tests: TestDetection;
  /** How the project writes code, layers 1 and 2 (the project's way, W2). */
  conventions: ProjectProfile;
  durationMs: number;
}

interface Row {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  fileHash: string;
}

export interface IndexOptions {
  /** Re-index every file even if nothing changed. */
  full?: boolean;
  log?: (line: string) => void;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function indexRepo(
  db: Db,
  embed: Embedder,
  config: Config,
  root: string,
  name: string,
  options: IndexOptions = {},
): Promise<IndexResult> {
  const log = options.log ?? console.log;
  const started = Date.now();
  const repo = await readRepo(root);
  log(`repo ${name}: ${repo.files.length} tracked files at ${repo.commit?.slice(0, 7) ?? "no commit"}`);

  // What is already indexed, and whether it can be reused at all.
  const previous = await db.query(
    "SELECT id, embedding_model, index_version FROM repos WHERE name = $1",
    [name],
  );
  const before = previous.rows[0] as { id: string; embedding_model: string; index_version: number | null } | undefined;
  const fullReason = options.full
    ? "--full was given"
    : !before
      ? "first index of this repository"
      : before.embedding_model !== config.embedding.model
        ? `embedding model changed from ${before.embedding_model}`
        : before.index_version !== INDEX_VERSION
          ? "the index format changed"
          : undefined;

  const known = new Map<string, string | null>();
  if (!fullReason) {
    const { rows } = await db.query(
      "SELECT DISTINCT path, file_hash FROM chunks WHERE repo_id = $1",
      [before!.id],
    );
    for (const row of rows) known.set(row.path, row.file_hash);
  }

  const rows: Row[] = [];
  const current = new Set<string>();
  const changed: string[] = [];
  const skipped: IndexResult["skipped"] = {};
  let filesUnchanged = 0;
  // Every file is read on every run (for its hash), so the habits are counted from all of them each time.
  const measured: MeasuredFile[] = [];
  for (const file of repo.files) {
    const read = await readTextFile(repo.root, file);
    if ("skipped" in read) {
      skipped[read.skipped] = (skipped[read.skipped] ?? 0) + 1;
      continue;
    }
    if (languageOf(file)) measured.push({ path: file, text: read.text });
    const chunks = chunkText(read.text);
    if (chunks.length === 0) continue; // an empty file has nothing to index
    current.add(file);
    const fileHash = sha256(read.text);
    if (known.get(file) === fileHash) {
      filesUnchanged++;
      continue;
    }
    changed.push(file);
    for (const chunk of chunks) rows.push({ path: file, fileHash, ...chunk });
  }
  // Indexed before, not indexable now: deleted, renamed away, or newly skipped.
  const removed = [...known.keys()].filter((path) => !current.has(path));
  log(
    `${fullReason ? `full index (${fullReason})` : "incremental index"}: ` +
      `${changed.length} files to index (${rows.length} chunks), ${filesUnchanged} unchanged, ` +
      `${removed.length} removed; skipped ${JSON.stringify(skipped)}`,
  );

  // The project's test suites, found by plain code from its files (read as data).
  const tests = await detectTests(repo.files, async (file) => {
    const read = await readTextFile(repo.root, file);
    return "text" in read ? read.text : undefined;
  });
  log(
    tests.suites.length === 0
      ? "tests: none found"
      : `tests: ${tests.suites.length} suite${tests.suites.length === 1 ? "" : "s"} found: ${tests.suites.map(describeSuite).join("; ")}`,
  );

  // How the project writes code (the project's way, W2): plain code over the same files, no model, no money.
  const conventions = await buildProfile(repo.commit, repo.files, measured, async (file) => {
    const read = await readTextFile(repo.root, file);
    return "text" in read ? read.text : undefined;
  });
  log(`way: ${describeProfile(conventions)}`);

  // The path is embedded with the content: "where is X" questions often match
  // the file name better than the text.
  const vectors = await embed(
    rows.map((row) => `${row.path}\n${row.content}`),
    "passage",
    (done, total) => {
      // Often enough for the screen's progress bar; each line is a few bytes.
      if (done === total || done % 32 === 0) log(`embedded ${done}/${total}`);
    },
  );

  const client = await db.connect();
  let files: number;
  let chunks: number;
  try {
    await client.query("BEGIN");
    // The project is found by its id from here on; its name is still unique (step 2 of names unique per owner).
    const saved = await client.query(
      `INSERT INTO repos (name, root, commit_sha, embedding_model, index_version, file_count, chunk_count, indexed_at)
       VALUES ($1, $2, $3, $4, $5, 0, 0, now())
       ON CONFLICT (name) DO UPDATE SET
         root = EXCLUDED.root, commit_sha = EXCLUDED.commit_sha,
         embedding_model = EXCLUDED.embedding_model, index_version = EXCLUDED.index_version,
         indexed_at = now()
       RETURNING id`,
      [name, repo.root, repo.commit ?? null, config.embedding.model, INDEX_VERSION],
    );
    const repoId = saved.rows[0].id as string;
    await client.query("UPDATE repos SET detected_tests = $2 WHERE id = $1", [
      repoId,
      JSON.stringify({ commit: repo.commit ?? null, ...tests }),
    ]);
    await client.query("UPDATE repos SET conventions = $2 WHERE id = $1", [repoId, JSON.stringify(conventions)]);
    if (fullReason) {
      await client.query("DELETE FROM chunks WHERE repo_id = $1", [repoId]);
    } else {
      await client.query("DELETE FROM chunks WHERE repo_id = $1 AND path = ANY($2::text[])", [
        repoId,
        [...changed, ...removed],
      ]);
    }
    const BATCH = 200;
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      await client.query(
        `INSERT INTO chunks (repo, repo_id, path, start_line, end_line, content, file_hash, embedding)
         SELECT $1, $8::bigint, t.path, t.start_line, t.end_line, t.content, t.file_hash, t.embedding::vector
         FROM unnest($2::text[], $3::int[], $4::int[], $5::text[], $6::text[], $7::text[])
           AS t(path, start_line, end_line, content, file_hash, embedding)`,
        [
          name,
          batch.map((r) => r.path),
          batch.map((r) => r.startLine),
          batch.map((r) => r.endLine),
          batch.map((r) => r.content),
          batch.map((r) => r.fileHash),
          batch.map((_, j) => toVector(vectors[i + j]!)),
          repoId,
        ],
      );
    }
    const counts = await client.query(
      `UPDATE repos SET
         file_count = (SELECT count(DISTINCT path) FROM chunks WHERE repo_id = $1),
         chunk_count = (SELECT count(*) FROM chunks WHERE repo_id = $1)
       WHERE id = $1 RETURNING file_count, chunk_count`,
      [repoId],
    );
    files = counts.rows[0].file_count;
    chunks = counts.rows[0].chunk_count;
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const result: IndexResult = {
    repo: name,
    commit: repo.commit,
    files,
    skipped,
    chunks,
    filesIndexed: changed.length,
    filesUnchanged,
    filesRemoved: removed.length,
    chunksEmbedded: rows.length,
    fullReason,
    tests,
    conventions,
    durationMs: Date.now() - started,
  };
  // Local embeddings: no tokens billed, cost is 0.
  await logRun(db, {
    kind: "index",
    repo: name,
    durationMs: result.durationMs,
    ok: true,
    detail: { ...result, embeddingModel: config.embedding.model },
  });
  return result;
}
