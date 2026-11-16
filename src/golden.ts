// The golden set: fixed questions with known answers, run through ask, scored
// without a model. It measures whether a change to retrieval or to the prompt
// made the Librarian better or worse, and what a question costs.

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ask, type AskDeps, type AskResult } from "./ask.ts";

const caseSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  /** The expected answer in prose, for the person reading the file. */
  expected: z.string().min(1),
  /** Case-insensitive regular expressions the answer must all match. */
  expect: z.array(z.string()).default([]),
  /** The answer must cite at least one of these files. */
  cite: z.array(z.string()).default([]),
  /** True when the only right answer is "I don't know". */
  dontKnow: z.boolean().default(false),
});

const goldenSchema = z.object({
  repo: z.string().min(1),
  about: z.string().optional(),
  cases: z.array(caseSchema).min(1),
});

export type GoldenCase = z.infer<typeof caseSchema>;
export type GoldenSet = z.infer<typeof goldenSchema>;

export async function loadGoldenSet(file: string): Promise<GoldenSet> {
  const parsed = goldenSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`${file} is not a valid golden set: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  for (const c of parsed.data.cases) {
    if (!c.dontKnow && c.expect.length === 0) {
      throw new Error(`${file}: case "${c.id}" needs "expect" patterns or "dontKnow": true`);
    }
    for (const pattern of c.expect) new RegExp(pattern, "i"); // throws on a bad pattern
  }
  return parsed.data;
}

export interface Verdict {
  pass: boolean;
  /** Why it failed; empty when it passed. */
  reasons: string[];
}

/** Scores one answer. Pure. */
export function score(
  c: GoldenCase,
  result: Pick<AskResult, "answer" | "outcome" | "citations">,
): Verdict {
  const reasons: string[] = [];
  const declined = result.outcome === "dont_know" || result.outcome === "weak_retrieval";

  if (c.dontKnow) {
    if (!declined) reasons.push(`should have said "I don't know" but outcome was ${result.outcome}`);
    return { pass: reasons.length === 0, reasons };
  }

  if (result.outcome !== "answered") {
    reasons.push(`outcome was ${result.outcome}, expected an answer`);
    return { pass: false, reasons };
  }
  for (const pattern of c.expect) {
    if (!new RegExp(pattern, "i").test(result.answer)) reasons.push(`answer does not match /${pattern}/i`);
  }
  if (c.cite.length > 0 && !result.citations.some((citation) => c.cite.includes(citation.path))) {
    const cited = [...new Set(result.citations.map((citation) => citation.path))].join(", ") || "nothing";
    reasons.push(`cited ${cited}; expected one of ${c.cite.join(", ")}`);
  }
  return { pass: reasons.length === 0, reasons };
}

export interface GoldenReport {
  repo: string;
  model: string;
  auth: string;
  passed: number;
  total: number;
  /** Total cost divided by all questions, including the ones answered without a model call. */
  avgCostUsd: number;
  totalCostUsd: number;
  modelCalls: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  cases: Array<{
    id: string;
    pass: boolean;
    reasons: string[];
    outcome: AskResult["outcome"];
    searches: string[];
    costUsd: number;
    durationMs: number;
    answer: string;
    citations: string[];
  }>;
}

export async function runGoldenSet(
  deps: AskDeps,
  golden: GoldenSet,
  log: (line: string) => void = console.log,
): Promise<GoldenReport> {
  const cases: GoldenReport["cases"] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let modelCalls = 0;

  // One at a time: answers are short, and the monthly cap is re-checked before each call.
  for (const [i, c] of golden.cases.entries()) {
    const result = await ask(deps, golden.repo, c.question);
    const verdict = score(c, result);
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    if (result.inputTokens > 0) modelCalls++;
    cases.push({
      id: c.id,
      ...verdict,
      outcome: result.outcome,
      searches: result.searches,
      costUsd: result.costUsd,
      durationMs: result.durationMs,
      answer: result.answer,
      citations: result.citations.map(
        (x) => `${x.path}:${x.startLine}${x.endLine > x.startLine ? `-${x.endLine}` : ""}`,
      ),
    });
    log(
      `${verdict.pass ? "PASS" : "FAIL"} ${i + 1}/${golden.cases.length} ${c.id} ` +
        `outcome=${result.outcome} searches=${result.searches.length} cost=$${result.costUsd.toFixed(4)} ` +
        `duration=${(result.durationMs / 1000).toFixed(1)}s` +
        (verdict.pass ? "" : ` :: ${verdict.reasons.join("; ")}`),
    );
  }

  const total = cases.length;
  const totalCostUsd = cases.reduce((sum, c) => sum + c.costUsd, 0);
  return {
    repo: golden.repo,
    model: deps.config.model,
    auth: deps.config.auth.mode,
    passed: cases.filter((c) => c.pass).length,
    total,
    avgCostUsd: totalCostUsd / total,
    totalCostUsd,
    modelCalls,
    avgDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0) / total,
    inputTokens,
    outputTokens,
    cases,
  };
}
