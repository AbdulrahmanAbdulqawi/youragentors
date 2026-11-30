import assert from "node:assert/strict";
import { test } from "node:test";
import type { AskResult } from "./ask.ts";
import { askAnswerView, CITED_LINES_MAX, citedLines } from "./ask-view.ts";
import type { Hit } from "./retrieve.ts";

const hit = (path: string, startLine: number, lines: string[]): Hit => ({
  path,
  startLine,
  endLine: startLine + lines.length - 1,
  content: lines.join("\n"),
  similarity: 0.9,
  keywordMatch: true,
});

test("a citation shows exactly its lines, numbered as in the file", () => {
  const hits = [hit("a.cs", 10, ["ten", "eleven", "twelve", "thirteen"])];
  const cited = citedLines({ path: "a.cs", startLine: 11, endLine: 12 }, hits);
  assert.deepEqual(cited.lines, [{ n: 11, text: "eleven" }, { n: 12, text: "twelve" }]);
  assert.equal(cited.cut, false);
});

test("a citation spread over two pieces of the same file takes each line from the piece that holds it", () => {
  const hits = [hit("a.cs", 1, ["one", "two"]), hit("b.cs", 3, ["other"]), hit("a.cs", 3, ["three", "four"])];
  const cited = citedLines({ path: "a.cs", startLine: 2, endLine: 3 }, hits);
  assert.deepEqual(cited.lines, [{ n: 2, text: "two" }, { n: 3, text: "three" }]);
});

test("a long range is cut to its first lines and says so; lines no piece holds are left out", () => {
  const many = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  const long = citedLines({ path: "a.cs", startLine: 1, endLine: 100 }, [hit("a.cs", 1, many)]);
  assert.equal(long.lines.length, CITED_LINES_MAX);
  assert.equal(long.cut, true);
  const missing = citedLines({ path: "a.cs", startLine: 5, endLine: 6 }, [hit("a.cs", 1, ["1", "2", "3", "4", "5"])]);
  assert.deepEqual(missing.lines, [{ n: 5, text: "5" }]);
});

test("the page gets the answer, its outcome, cost and the cited lines, never the raw pieces", () => {
  const result = {
    question: "Who can open the form?",
    answer: "Only confirmed guests [a.cs:2].",
    outcome: "answered",
    citations: [{ path: "a.cs", startLine: 2, endLine: 2 }],
    invalidCitations: [],
    hits: [hit("a.cs", 1, ["one", "two", "three"])],
    searches: ["form token"],
    topSimilarity: 0.8,
    inputTokens: 100,
    outputTokens: 20,
    costUsd: 0.05,
    durationMs: 9000,
  } satisfies AskResult;
  const view = askAnswerView(result);
  assert.deepEqual(view.citations, [{ path: "a.cs", startLine: 2, endLine: 2, lines: [{ n: 2, text: "two" }], cut: false }]);
  assert.equal(view.searches, 1);
  assert.equal("hits" in view, false);
});
