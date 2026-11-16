// The index command: chunk a local git repository and store the chunks with
// their embeddings in pgvector. A re-index replaces the repository's chunks
// in one transaction, so readers never see a half-indexed repository.

import { chunkText } from "./chunk.ts";
import type { Config } from "./config.ts";
import { type Db, logRun, toVector } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { readRepo, readTextFile, type SkipReason } from "./repo.ts";

export interface IndexResult {
  repo: string;
  commit: string | undefined;
  files: number;
  skipped: Partial<Record<SkipReason, number>>;
  chunks: number;
  durationMs: number;
}

interface Row {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
}

export async function indexRepo(
  db: Db,
  embed: Embedder,
  config: Config,
  root: string,
  name: string,
  log: (line: string) => void = console.log,
): Promise<IndexResult> {
  const started = Date.now();
  const repo = await readRepo(root);
  log(`repo ${name}: ${repo.files.length} tracked files at ${repo.commit?.slice(0, 7) ?? "no commit"}`);

  const rows: Row[] = [];
  const skipped: IndexResult["skipped"] = {};
  let files = 0;
  for (const file of repo.files) {
    const read = await readTextFile(repo.root, file);
    if ("skipped" in read) {
      skipped[read.skipped] = (skipped[read.skipped] ?? 0) + 1;
      continue;
    }
    files++;
    for (const chunk of chunkText(read.text)) rows.push({ path: file, ...chunk });
  }
  log(`chunked ${files} files into ${rows.length} chunks; skipped ${JSON.stringify(skipped)}`);

  // The path is embedded with the content: "where is X" questions often match
  // the file name better than the text.
  const vectors = await embed(
    rows.map((row) => `${row.path}\n${row.content}`),
    "passage",
    (done, total) => {
      if (done === total || done % 160 === 0) log(`embedded ${done}/${total}`);
    },
  );

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO repos (name, root, commit_sha, embedding_model, file_count, chunk_count, indexed_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (name) DO UPDATE SET
         root = EXCLUDED.root, commit_sha = EXCLUDED.commit_sha,
         embedding_model = EXCLUDED.embedding_model, file_count = EXCLUDED.file_count,
         chunk_count = EXCLUDED.chunk_count, indexed_at = now()`,
      [name, repo.root, repo.commit ?? null, config.embedding.model, files, rows.length],
    );
    await client.query("DELETE FROM chunks WHERE repo = $1", [name]);
    const BATCH = 200;
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      await client.query(
        `INSERT INTO chunks (repo, path, start_line, end_line, content, embedding)
         SELECT $1, t.path, t.start_line, t.end_line, t.content, t.embedding::vector
         FROM unnest($2::text[], $3::int[], $4::int[], $5::text[], $6::text[])
           AS t(path, start_line, end_line, content, embedding)`,
        [
          name,
          batch.map((r) => r.path),
          batch.map((r) => r.startLine),
          batch.map((r) => r.endLine),
          batch.map((r) => r.content),
          batch.map((_, j) => toVector(vectors[i + j]!)),
        ],
      );
    }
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
    chunks: rows.length,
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
