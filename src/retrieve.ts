// Hybrid search for a question: nearest chunks by embedding, plus chunks that
// contain the question's words, merged with reciprocal rank fusion.
//
// The keyword half matters for code: embeddings rank prose (a README) above
// the source file that actually holds an identifier.

import { type Db, toVector } from "./db.ts";
import type { Embedder } from "./embed.ts";

export interface Hit {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  /** Cosine similarity to the question, 1 = identical direction. */
  similarity: number;
  /** True when the chunk contains at least one of the question's keywords. */
  keywordMatch: boolean;
}

/** Candidates taken from each half before merging. */
const CANDIDATES = 30;

/**
 * How much a keyword rank counts next to an embedding rank. Below 1 because
 * keyword rank favours files that repeat a word (a stylesheet full of
 * ".price" rules) over the passage that answers the question.
 */
const KEYWORD_WEIGHT = 0.4;

const STOPWORDS = new Set(
  ("the and for are but not you all any can had her was one our out has have how its may new now " +
    "see two way who did get use this that with from they will what when where which does into " +
    "than then them were your there their about would could should been being also each other " +
    "some such only over more most very just like many much used using").split(" "),
);

/**
 * The question's meaningful words as an OR query for Postgres full-text
 * search. Only letters, digits and underscores survive, so the result is
 * always a valid tsquery, whatever the question contains.
 */
export function keywordQuery(question: string): string {
  const words = question.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [];
  return [...new Set(words.filter((word) => !STOPWORDS.has(word)))].slice(0, 24).join(" | ");
}

/**
 * The keyword weight for a search the model writes itself. Those queries are
 * mostly identifiers it expects in the code ("MaxFailedAccessAttempts"), where
 * an exact word match is the best evidence there is, so it counts in full.
 */
export const IDENTIFIER_KEYWORD_WEIGHT = 1;

/**
 * Text as searchable words. Punctuation is turned into spaces first, because
 * Postgres's parser otherwise keeps a dotted name such as
 * `options.Lockout.MaxFailedAccessAttempts` as one token, and a search for
 * `MaxFailedAccessAttempts` never matches it.
 */
const WORDS = (expression: string): string =>
  `to_tsvector('simple', regexp_replace(${expression}, '[^[:alnum:]_]+', ' ', 'g'))`;

export async function retrieve(
  db: Db,
  embed: Embedder,
  repo: string,
  question: string,
  limit: number,
  keywordWeight: number = KEYWORD_WEIGHT,
): Promise<Hit[]> {
  // Chunks are found by the project's id; the name only finds the id (step 2 of names unique per owner).
  const known = await db.query("SELECT id FROM repos WHERE name = $1", [repo]);
  if (known.rowCount === 0) {
    throw new Error(`Repository "${repo}" is not indexed. Run the index command first.`);
  }
  const repoId = known.rows[0].id as string;
  const [vector] = await embed([question], "query");
  const { rows } = await db.query(
    `WITH by_vector AS (
       SELECT id, row_number() OVER (ORDER BY embedding <=> $2::vector) AS rank
       FROM chunks WHERE repo_id = $1
       ORDER BY embedding <=> $2::vector LIMIT $5
     ),
     keyword AS (
       SELECT CASE WHEN $3 = '' THEN NULL ELSE to_tsquery('simple', $3) END AS q
     ),
     matching AS (
       SELECT id, doc, q,
              -- How many different words of the query the chunk contains.
              (SELECT count(*) FROM unnest(string_to_array($3, ' | ')) AS term
               WHERE doc @@ to_tsquery('simple', term)) AS distinct_terms
       FROM (SELECT id, ${WORDS("path || ' ' || content")} AS doc
             FROM chunks WHERE repo_id = $1) AS docs, keyword
       WHERE doc @@ q
     ),
     by_keyword AS (
       -- Most different words first, then Postgres's own rank. Its rank alone
       -- has no notion of a rare word: a chunk repeating one common word beat
       -- the chunk holding the two exact identifiers that were asked for.
       SELECT id, row_number() OVER (ORDER BY distinct_terms DESC, ts_rank_cd(doc, q) DESC, id) AS rank
       FROM matching
       ORDER BY distinct_terms DESC, ts_rank_cd(doc, q) DESC, id LIMIT $5
     )
     SELECT c.path, c.start_line, c.end_line, c.content,
            1 - (c.embedding <=> $2::vector) AS similarity,
            -- Does this chunk itself contain a keyword? Not "is it among the
            -- top keyword candidates": in a large repository thousands of
            -- chunks match and the best ones by embedding are rarely in that list.
            COALESCE(${WORDS("c.path || ' ' || c.content")} @@ (SELECT q FROM keyword), false)
              AS keyword_match
     FROM chunks c
     LEFT JOIN by_vector v ON v.id = c.id
     LEFT JOIN by_keyword k ON k.id = c.id
     WHERE v.id IS NOT NULL OR k.id IS NOT NULL
     ORDER BY COALESCE(1.0 / (60 + v.rank), 0) + $6 * COALESCE(1.0 / (60 + k.rank), 0) DESC, c.id
     LIMIT $4`,
    [repoId, toVector(vector!), keywordQuery(question), limit, CANDIDATES, keywordWeight],
  );
  return rows.map((row) => ({
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    content: row.content,
    similarity: Number(row.similarity),
    keywordMatch: row.keyword_match,
  }));
}
