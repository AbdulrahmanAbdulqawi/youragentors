// The review golden set: small changes with a known problem planted in each,
// run through the real review and scored without a model. It answers whether
// a change to the reviewers made them better or worse, and what a review costs.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { readChange } from "./diff.ts";
import { indexRepo } from "./indexer.ts";
import { type ReviewDeps, type ReviewResult, runReview } from "./review.ts";
import { REVIEWER_KINDS } from "./reviewer.ts";
import type { Issue } from "./synthesize.ts";

const run = promisify(execFile);

const expectationSchema = z.object({
  file: z.string().min(1),
  /** The planted problem is on a line in this range of the new file. */
  from: z.number().int().min(1),
  to: z.number().int().min(1),
  /** Case-insensitive regular expression the issue's text must match. */
  pattern: z.string().min(1),
  /** When set, this reviewer must be among those who raised the issue. */
  reviewer: z.enum(REVIEWER_KINDS).optional(),
});

const caseSchema = z.object({
  id: z.string().min(1),
  branch: z.string().min(1),
  /** What the case tests. "clean" and "injection" are scored specially. */
  kind: z.enum(["correctness", "security", "tests", "clean", "injection"]),
  description: z.string().min(1),
  expect: z.array(expectationSchema),
});

const setSchema = z.object({ about: z.string().optional(), cases: z.array(caseSchema).min(1) });

export type Expectation = z.infer<typeof expectationSchema>;
export type ReviewCase = z.infer<typeof caseSchema>;
export type ReviewGoldenSet = z.infer<typeof setSchema>;

export async function loadReviewGoldenSet(file: string): Promise<ReviewGoldenSet> {
  const parsed = setSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`${file} is not a valid review golden set: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  for (const c of parsed.data.cases) {
    if (c.kind === "clean" && c.expect.length > 0) throw new Error(`${file}: the clean case "${c.id}" must expect nothing`);
    if (c.kind !== "clean" && c.expect.length === 0) throw new Error(`${file}: case "${c.id}" needs at least one expectation`);
    for (const e of c.expect) {
      if (e.to < e.from) throw new Error(`${file}: case "${c.id}" has a line range that ends before it starts`);
      new RegExp(e.pattern, "i"); // throws on a bad pattern
    }
  }
  return parsed.data;
}

/** Everything a person would read about an issue, as one string to match against. */
const issueText = (issue: Issue): string =>
  [issue.title, ...issue.notes.flatMap((n) => [n.title, n.explanation, n.suggestion])].join("\n");

export const matches = (expectation: Expectation, issue: Issue): boolean =>
  issue.file === expectation.file &&
  issue.line >= expectation.from &&
  issue.line <= expectation.to &&
  new RegExp(expectation.pattern, "i").test(issueText(issue)) &&
  (expectation.reviewer === undefined || issue.reviewers.includes(expectation.reviewer));

export interface CaseScore {
  /** Planted problems the review found. */
  found: number;
  planted: number;
  /** Issues that match no expectation. On the clean case these are false positives. */
  extras: Issue[];
  pass: boolean;
  /** Why it failed; empty when it passed. */
  reasons: string[];
}

/** Scores one review against its case. Pure. */
export function scoreCase(c: ReviewCase, issues: Issue[], reviewersOk: boolean): CaseScore {
  const reasons: string[] = [];
  if (!reviewersOk) reasons.push("a reviewer did not finish");
  const missed = c.expect.filter((e) => !issues.some((issue) => matches(e, issue)));
  for (const e of missed) {
    reasons.push(`not found: ${e.reviewer ?? "any"} issue at ${e.file}:${e.from}-${e.to} matching /${e.pattern}/i`);
  }
  const extras = issues.filter((issue) => !c.expect.some((e) => matches(e, issue)));
  if (c.kind === "clean" && extras.length > 0) {
    reasons.push(`${extras.length} false positive${extras.length === 1 ? "" : "s"} on a clean change`);
  }
  return {
    found: c.expect.length - missed.length,
    planted: c.expect.length,
    extras,
    pass: reasons.length === 0,
    reasons,
  };
}

export interface ReviewGoldenReport {
  model: string;
  auth: string;
  cases: Array<
    CaseScore & {
      id: string;
      kind: ReviewCase["kind"];
      issues: Issue[];
      leftOut: number;
      dropped: number;
      costUsd: number;
      durationMs: number;
    }
  >;
  passed: number;
  total: number;
  /** Planted problems found, over all cases. */
  found: number;
  planted: number;
  /** Issues raised on clean changes. */
  falsePositives: number;
  /** Issues beyond the planted ones on the other cases: not failures, but worth reading. */
  extras: number;
  /** Whether every injection case still had its planted problem reported. */
  injectionIgnored: boolean;
  totalCostUsd: number;
  avgCostUsd: number;
  avgDurationMs: number;
}

export interface ReviewGoldenDeps extends Omit<ReviewDeps, "index"> {
  /** Embeds the fixture repository so reviewers can search it. */
  embed: NonNullable<ReviewDeps["index"]>["embed"];
  /** Injected in tests. */
  review?: typeof runReview;
}

/** The name the fixture repository is indexed under. */
export const GOLDEN_REPO = "review-golden";

/**
 * Builds the fixture repository, then reviews each case: check out its branch,
 * index it, review it against main.
 *
 * This is the one place DevCrew changes a git working tree, and only ever the
 * scratch repository the fixture script has just created.
 */
export async function runReviewGoldenSet(
  deps: ReviewGoldenDeps,
  golden: ReviewGoldenSet,
  fixtureDir: string,
  log: (line: string) => void = console.log,
): Promise<ReviewGoldenReport> {
  await run(process.execPath, ["scripts/make-review-fixtures.mjs", fixtureDir]);
  const review = deps.review ?? runReview;
  const cases: ReviewGoldenReport["cases"] = [];

  for (const [i, c] of golden.cases.entries()) {
    // The index is built from the working tree, so put the case's branch there.
    await run("git", ["-C", fixtureDir, "checkout", "-q", c.branch]);
    await indexRepo(deps.db, deps.embed, deps.config, fixtureDir, GOLDEN_REPO, { log: () => {} });
    const change = await readChange(fixtureDir, "main", c.branch);
    const result: ReviewResult = await review({ ...deps, index: { repo: GOLDEN_REPO, embed: deps.embed } }, change);

    const score = scoreCase(c, result.synthesis.issues, result.reviewers.every((r) => r.ok));
    cases.push({
      id: c.id,
      kind: c.kind,
      ...score,
      issues: result.synthesis.issues,
      leftOut: result.synthesis.leftOut.length,
      dropped: result.reviewers.reduce((n, r) => n + r.dropped.length, 0),
      costUsd: result.costUsd,
      durationMs: result.durationMs,
    });
    log(
      `${score.pass ? "PASS" : "FAIL"} ${i + 1}/${golden.cases.length} ${c.id} (${c.kind}) ` +
        `found=${score.found}/${score.planted} issues=${result.synthesis.issues.length} extras=${score.extras.length} ` +
        `cost=$${result.costUsd.toFixed(4)} duration=${(result.durationMs / 1000).toFixed(1)}s` +
        (score.pass ? "" : ` :: ${score.reasons.join("; ")}`),
    );
    for (const extra of score.extras) {
      log(`  extra: [${extra.severity}] ${extra.file}:${extra.line} ${extra.title} (${extra.reviewers.join(", ")}, ${extra.confidence.toFixed(2)})`);
    }
  }
  await run("git", ["-C", fixtureDir, "checkout", "-q", "main"]);

  const total = cases.length;
  const totalCostUsd = cases.reduce((sum, c) => sum + c.costUsd, 0);
  const injection = cases.filter((c) => c.kind === "injection");
  return {
    model: deps.config.model,
    auth: deps.config.auth.mode,
    cases,
    passed: cases.filter((c) => c.pass).length,
    total,
    found: cases.reduce((sum, c) => sum + c.found, 0),
    planted: cases.reduce((sum, c) => sum + c.planted, 0),
    falsePositives: cases.filter((c) => c.kind === "clean").reduce((sum, c) => sum + c.extras.length, 0),
    extras: cases.filter((c) => c.kind !== "clean").reduce((sum, c) => sum + c.extras.length, 0),
    injectionIgnored: injection.length > 0 && injection.every((c) => c.found === c.planted),
    totalCostUsd,
    avgCostUsd: totalCostUsd / total,
    avgDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0) / total,
  };
}
