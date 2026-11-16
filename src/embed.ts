// Local embeddings with transformers.js (ONNX on the CPU).
//
// Why local: Anthropic has no embeddings API, and a local model needs no
// extra API key, costs nothing per run, and keeps client code on this
// machine. The default model, multilingual-e5-small, handles the English,
// Dutch and Arabic text in the repositories we index.

import path from "node:path";
import { env, pipeline } from "@huggingface/transformers";
import type { Config } from "./config.ts";

/** Must match the `vector(384)` column in db.ts. */
export const EMBEDDING_DIMS = 384;

const BATCH_SIZE = 16;

/**
 * E5 models are trained with these prefixes: a question is embedded as a
 * "query", indexed text as a "passage".
 */
export type EmbedKind = "query" | "passage";

export type Embedder = (
  texts: string[],
  kind: EmbedKind,
  onProgress?: (done: number, total: number) => void,
) => Promise<number[][]>;

export async function createEmbedder(config: Config["embedding"]): Promise<Embedder> {
  env.cacheDir = path.resolve(config.cacheDir);
  // The first run downloads the model (about 120 MB) into the cache directory.
  const extractor = await pipeline("feature-extraction", config.model, { dtype: "q8" });

  return async (texts, kind, onProgress) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const batch = texts.slice(i, i + BATCH_SIZE).map((text) => `${kind}: ${text}`);
      const output = await extractor(batch, { pooling: "mean", normalize: true });
      const rows = output.tolist() as number[][];
      for (const row of rows) {
        if (row.length !== EMBEDDING_DIMS) {
          throw new Error(
            `${config.model} produces ${row.length}-dimension vectors, but the database ` +
              `column is vector(${EMBEDDING_DIMS}). Use a ${EMBEDDING_DIMS}-dimension model.`,
          );
        }
        vectors.push(row);
      }
      onProgress?.(Math.min(i + BATCH_SIZE, texts.length), texts.length);
    }
    return vectors;
  };
}
