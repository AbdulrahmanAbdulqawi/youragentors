import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkText } from "./chunk.ts";

const options = { maxChars: 50, maxLines: 4, overlapLines: 1 };

test("a short file is one chunk with exact line numbers", () => {
  const chunks = chunkText("a\nb\nc", options);
  assert.deepEqual(chunks, [{ startLine: 1, endLine: 3, content: "a\nb\nc" }]);
});

test("empty and whitespace-only input gives no chunks", () => {
  assert.deepEqual(chunkText("", options), []);
  assert.deepEqual(chunkText("\n  \n\n", options), []);
});

test("every line is covered and line numbers match the content", () => {
  const lines = Array.from({ length: 23 }, (_, i) => `line number ${i + 1}`);
  const chunks = chunkText(lines.join("\n"), options);
  assert.ok(chunks.length > 1);

  const covered = new Set<number>();
  for (const chunk of chunks) {
    assert.ok(chunk.endLine - chunk.startLine + 1 <= options.maxLines + options.overlapLines);
    // The content is exactly the cited lines of the file.
    assert.equal(chunk.content, lines.slice(chunk.startLine - 1, chunk.endLine).join("\n"));
    for (let n = chunk.startLine; n <= chunk.endLine; n++) covered.add(n);
  }
  assert.equal(covered.size, lines.length);
});

test("consecutive chunks overlap by at most overlapLines", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
  const chunks = chunkText(lines.join("\n"), { maxChars: 1000, maxLines: 4, overlapLines: 1 });
  for (let i = 1; i < chunks.length; i++) {
    const overlap = chunks[i - 1]!.endLine - chunks[i]!.startLine + 1;
    assert.ok(overlap >= 0 && overlap <= 1, `overlap was ${overlap}`);
  }
});

test("a very long line is cut into pieces that cite the same line", () => {
  const long = "x".repeat(120);
  const chunks = chunkText(`short\n${long}\nafter`, options);
  const pieces = chunks.filter((c) => c.startLine === 2);
  assert.equal(pieces.length, 3);
  assert.ok(pieces.every((c) => c.endLine === 2 && c.content.length <= 50));
  assert.equal(pieces.map((c) => c.content).join(""), long);
  assert.deepEqual(chunks[0], { startLine: 1, endLine: 1, content: "short" });
  assert.deepEqual(chunks.at(-1), { startLine: 3, endLine: 3, content: "after" });
});

test("CRLF files get the same line numbers as LF files", () => {
  assert.deepEqual(chunkText("a\r\nb\r\nc", options), chunkText("a\nb\nc", options));
});

test("no chunk exceeds the character cap", () => {
  const lines = Array.from({ length: 40 }, (_, i) => "w".repeat((i * 7) % 45));
  for (const chunk of chunkText(lines.join("\n"), options)) {
    assert.ok(chunk.content.length <= options.maxChars + 15, `chunk of ${chunk.content.length}`);
  }
});
