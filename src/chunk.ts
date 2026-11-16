// Splits a text file into line-addressed chunks. Pure: no I/O.
//
// Chunks are small enough for the embedding model (about 512 tokens) and
// carry exact 1-based line numbers, because every answer must cite file:line.

export interface Chunk {
  /** 1-based, inclusive. */
  readonly startLine: number;
  /** 1-based, inclusive. */
  readonly endLine: number;
  readonly content: string;
}

export interface ChunkOptions {
  /** Soft cap on characters per chunk. */
  readonly maxChars: number;
  /** Hard cap on lines per chunk. */
  readonly maxLines: number;
  /** Lines repeated at the start of the next chunk, when they are short. */
  readonly overlapLines: number;
}

export const defaultChunkOptions: ChunkOptions = {
  maxChars: 1200,
  maxLines: 60,
  overlapLines: 2,
};

export function chunkText(text: string, options: ChunkOptions = defaultChunkOptions): Chunk[] {
  const { maxChars, maxLines, overlapLines } = options;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const chunks: Chunk[] = [];

  const push = (startLine: number, endLine: number, content: string) => {
    if (content.trim() !== "") chunks.push({ startLine, endLine, content });
  };

  let start = 0; // index of the first line of the chunk being built
  let size = 0; // characters in the chunk being built

  const flush = (end: number) => {
    // Lines [start, end) form a chunk.
    if (end > start) push(start + 1, end, lines.slice(start, end).join("\n"));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    // A single line that is too long on its own (minified code, a long HTML
    // paragraph) is cut into pieces that all cite the same line.
    if (line.length > maxChars) {
      flush(i);
      for (let at = 0; at < line.length; at += maxChars) {
        push(i + 1, i + 1, line.slice(at, at + maxChars));
      }
      start = i + 1;
      size = 0;
      continue;
    }

    const full = size + line.length + 1 > maxChars || i - start >= maxLines;
    if (full && i > start) {
      flush(i);
      // Start the next chunk a little earlier, so a statement that straddles
      // the cut is whole in at least one chunk.
      let back = 0;
      let backChars = 0;
      while (back < overlapLines && i - back - 1 > start) {
        const previous = lines[i - back - 1] ?? "";
        if (backChars + previous.length > maxChars / 4) break;
        backChars += previous.length + 1;
        back++;
      }
      start = i - back;
      size = backChars;
    }
    size += line.length + 1;
  }
  flush(lines.length);
  return chunks;
}
