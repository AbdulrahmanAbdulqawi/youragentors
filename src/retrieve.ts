// Nearest-chunk search for a question, by cosine similarity.

import { type Db, toVector } from "./db.ts";
import type { Embedder } from "./embed.ts";

export interface Hit {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  /** Cosine similarity, 1 = identical direction. */
  similarity: number;
}

export async function retrieve(
  db: Db,
  embed: Embedder,
  repo: string,
  question: string,
  limit: number,
): Promise<Hit[]> {
  const known = await db.query("SELECT 1 FROM repos WHERE name = $1", [repo]);
  if (known.rowCount === 0) {
    throw new Error(`Repository "${repo}" is not indexed. Run the index command first.`);
  }
  const [vector] = await embed([question], "query");
  const { rows } = await db.query(
    `SELECT path, start_line, end_line, content, 1 - (embedding <=> $2::vector) AS similarity
     FROM chunks WHERE repo = $1
     ORDER BY embedding <=> $2::vector
     LIMIT $3`,
    [repo, toVector(vector!), limit],
  );
  return rows.map((row) => ({
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    content: row.content,
    similarity: Number(row.similarity),
  }));
}
