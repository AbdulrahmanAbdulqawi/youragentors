// What the screen's Ask page shows of an answer: the answer, how it came out,
// what it cost, and for each citation the exact lines it points to, cut from
// the pieces of code the model was shown. Pure: no model call, no database.

import type { AskResult, Outcome } from "./ask.ts";
import type { Hit } from "./retrieve.ts";

/** The most lines one citation shows; a longer range is cut and says so. */
export const CITED_LINES_MAX = 40;

export interface CitedLines {
  path: string;
  startLine: number;
  endLine: number;
  /** The cited lines with their numbers, as the model saw them. */
  lines: { n: number; text: string }[];
  /** True when the range was longer than CITED_LINES_MAX and only its start is shown. */
  cut: boolean;
}

export interface AskAnswerView {
  question: string;
  answer: string;
  outcome: Outcome;
  citations: CitedLines[];
  costUsd: number;
  durationMs: number;
  /** How many extra searches the model ran. */
  searches: number;
}

/** The lines of one citation, from the hits that hold them; lines no hit holds are left out. */
export function citedLines(citation: { path: string; startLine: number; endLine: number }, hits: Hit[]): CitedLines {
  const last = Math.min(citation.endLine, citation.startLine + CITED_LINES_MAX - 1);
  const lines: CitedLines["lines"] = [];
  for (let n = citation.startLine; n <= last; n++) {
    const hit = hits.find((h) => h.path === citation.path && n >= h.startLine && n <= h.endLine);
    const text = hit?.content.split("\n")[n - hit.startLine];
    if (text !== undefined) lines.push({ n, text });
  }
  return { ...citation, lines, cut: citation.endLine > last };
}

export function askAnswerView(result: AskResult): AskAnswerView {
  return {
    question: result.question,
    answer: result.answer,
    outcome: result.outcome,
    citations: result.citations.map((c) => citedLines(c, result.hits)),
    costUsd: result.costUsd,
    durationMs: result.durationMs,
    searches: result.searches.length,
  };
}
