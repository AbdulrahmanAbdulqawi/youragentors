// The review command: read a change, plan its budget, run the three
// reviewers in parallel, and merge what they found into one review.

import { randomBytes } from "node:crypto";
import { type CallModel, MAX_OUTPUT_TOKENS } from "./agent.ts";
import { searchTool } from "./ask.ts";
import { allowanceForReview, planReview, REVIEW_SPLIT, type ReviewPlan, spentThisMonth } from "./budget.ts";
import { type Config, requireCredentials } from "./config.ts";
import { type Db, logRun } from "./db.ts";
import { type Change, renderChange, renderSkipped } from "./diff.ts";
import type { Embedder } from "./embed.ts";
import { maxTokens, priceFor, utf8Bytes } from "./pricing.ts";
import { formatChunks } from "./prompt.ts";
import { IDENTIFIER_KEYWORD_WEIGHT, retrieve } from "./retrieve.ts";
import { readFileAtCommit, readFileTool } from "./review-tools.ts";
import { REVIEWER_KINDS, type ReviewerKind, reviewerPrompt, type ReviewerResult, runReviewer } from "./reviewer.ts";
import { renderReview, type Synthesis, synthesize } from "./synthesize.ts";
import type { ReviewTracer } from "./trace.ts";

/** Tool calls a reviewer may make when the budget allows all of them. */
export const REVIEW_TOOL_CALLS = 4;
/** The most bytes one tool result may hold; the budget plan relies on it. */
export const REVIEW_TOOL_BYTES = 9000;
/**
 * The reviewers of a change. budget.ts gives each of them the same share of
 * the review's allowance (REVIEW_SPLIT), so the two must agree on the count.
 */
const REVIEWERS: readonly ReviewerKind[] = REVIEWER_KINDS;
if (REVIEWERS.length !== REVIEW_SPLIT.reviewers) {
  throw new Error("REVIEW_SPLIT.reviewers does not match the number of reviewers");
}

export interface PreparedReview {
  /** The diff as the reviewers will read it. */
  rendered: string;
  /** Bytes of one reviewer's prompt: instructions plus the rendered diff. */
  promptBytes: number;
  /** An upper bound on the tokens of that prompt. */
  promptTokens: number;
  /** What this review may spend in total, after the monthly cap. */
  allowanceUsd: number;
  plan: ReviewPlan;
  /** False when the model has no list price here and the dearest was assumed. */
  priceKnown: boolean;
}

/**
 * Sizes a review before any model call. Throws BudgetError when the month is
 * used up or the change is too large for one reviewer's share.
 */
export function prepareReview(config: Config, change: Change, spent: number): PreparedReview {
  const rendered = renderChange(change.files) + renderSkipped(change.skipped);
  // The real prompts, with the longest boundary and tool list they can have.
  // Every reviewer gets the same share, so the largest prompt sets the plan.
  const promptBytes = Math.max(
    ...REVIEWERS.map((kind) => {
      const prompt = reviewerPrompt(kind, rendered, "0".repeat(12), {
        names: ["read_file", "search"],
        maxCalls: REVIEW_TOOL_CALLS,
      });
      return utf8Bytes(prompt.system) + utf8Bytes(prompt.user);
    }),
  );
  const allowanceUsd = allowanceForReview(config.budget, spent);
  const { price, known } = priceFor(config.model);
  const plan = planReview({
    allowanceUsd,
    price,
    promptBytes,
    toolBytes: REVIEW_TOOL_BYTES,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxToolCalls: REVIEW_TOOL_CALLS,
  });
  return { rendered, promptBytes, promptTokens: maxTokens(promptBytes), allowanceUsd, plan, priceKnown: known };
}

/** A plain-text summary of the change and the plan, for the terminal. */
export function describeReview(config: Config, change: Change, prepared: PreparedReview | undefined): string {
  const short = (sha: string) => sha.slice(0, 7);
  const out: string[] = [
    `Change: ${change.repoRoot}`,
    `  ${change.base} (${short(change.baseCommit)}) -> ${change.head} (${short(change.headCommit)}), ` +
      `from their merge base ${short(change.mergeBase)}`,
    `Files to review: ${change.files.length} (+${change.added} -${change.deleted} lines)`,
  ];
  for (const file of change.files) {
    let plus = 0;
    let minus = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") plus++;
        else if (line.kind === "del") minus++;
      }
    }
    out.push(`  ${file.path} (${file.status}${file.oldPath ? `, was ${file.oldPath}` : ""}) +${plus} -${minus}`);
  }
  if (change.skipped.length > 0) {
    out.push(`Skipped: ${change.skipped.length}`);
    for (const skip of change.skipped) out.push(`  ${skip.path} (${skip.reason})`);
  }
  if (!prepared) {
    out.push("Nothing to review: the change has no reviewable lines.");
    return out.join("\n");
  }
  const { plan } = prepared;
  out.push(
    `Size: ${prepared.promptBytes.toLocaleString("en-US")} bytes per reviewer prompt, ` +
      `at most ${prepared.promptTokens.toLocaleString("en-US")} tokens`,
    `Budget: review allowance $${prepared.allowanceUsd.toFixed(2)} ` +
      `(cap $${config.budget.maxUsdPerReview.toFixed(2)}), model ${config.model}` +
      (prepared.priceKnown ? "" : " (no list price known; the dearest model was assumed)"),
    `  each reviewer: $${plan.reviewerUsd.toFixed(2)}, worst case $${plan.reviewerWorstCaseUsd.toFixed(4)}, ` +
      `tool calls allowed ${plan.toolCalls}/${REVIEW_TOOL_CALLS}`,
    "  synthesizer: plain code, no model call",
    `  whole review, worst case: $${plan.worstCaseUsd.toFixed(4)}`,
  );
  return out.join("\n");
}

export interface ReviewDeps {
  db: Db;
  config: Config;
  callModel: CallModel;
  /**
   * Gives the reviewers a `search` tool over the repository's index. Absent
   * when the repository is not indexed; they then have `read_file` only.
   */
  index?: { repo: string; embed: Embedder };
  /** Sends each review to Langfuse; absent when tracing is not configured. */
  tracer?: ReviewTracer;
}

export interface ReviewResult {
  change: Change;
  prepared: PreparedReview;
  reviewers: ReviewerResult[];
  /** Whether the reviewers had the search tool. */
  searchAvailable: boolean;
  /** The reviewers' findings merged into one review. */
  synthesis: Synthesis;
  /** The review as Markdown. */
  markdown: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

/** Runs the reviewers on a change and logs the run. */
export async function runReview(deps: ReviewDeps, change: Change): Promise<ReviewResult> {
  const { db, config } = deps;
  const started = Date.now();
  // Fail before any work if the credentials are missing, the month is used
  // up, or the change is too large for the budget.
  const credentials = requireCredentials(config);
  const prepared = prepareReview(config, change, await spentThisMonth(db));
  const boundary = randomBytes(6).toString("hex");

  const tools = [
    readFileTool(async (path, startLine, endLine) => {
      const read = await readFileAtCommit(change.repoRoot, change.headCommit, path, {
        startLine,
        endLine,
        maxBytes: REVIEW_TOOL_BYTES,
        boundary,
      });
      return read.text;
    }),
  ];
  const { index } = deps;
  if (index) {
    tools.push(
      searchTool(async (query) => {
        const hits = await retrieve(db, index.embed, index.repo, query, 6, IDENTIFIER_KEYWORD_WEIGHT);
        // Take chunks while they fit: the budget plan counted on this size.
        const kept = [];
        for (const hit of hits) {
          if (utf8Bytes(formatChunks([...kept, hit], boundary)) > REVIEW_TOOL_BYTES) break;
          kept.push(hit);
        }
        return kept.length > 0 ? formatChunks(kept, boundary) : "No chunks found for that query.";
      }),
    );
  }

  // In parallel: the reviewers do not see each other's work.
  const reviewersStarted = Date.now();
  const reviewers = await Promise.all(
    REVIEWERS.map((kind) =>
      runReviewer({ callModel: deps.callModel, credentials, model: config.model, tools }, kind, change, prepared.rendered, {
        maxUsd: prepared.plan.reviewerUsd,
        maxToolCalls: prepared.plan.toolCalls,
        boundary,
      }),
    ),
  );

  const synthesisStarted = Date.now();
  const synthesis = synthesize(
    reviewers.flatMap((r) => r.findings),
    config.review.minConfidence,
  );
  const markdown = renderReview(synthesis, {
    base: change.base,
    head: change.head,
    baseCommit: change.baseCommit,
    headCommit: change.headCommit,
    files: change.files.length,
    added: change.added,
    deleted: change.deleted,
    skipped: change.skipped,
    reviewers,
    model: config.model,
  });
  const synthesisEnded = Date.now();

  const sum =(pick: (r: ReviewerResult) => number) => reviewers.reduce((total, r) => total + pick(r), 0);
  const result: ReviewResult = {
    change,
    prepared,
    reviewers,
    searchAvailable: index !== undefined,
    synthesis,
    markdown,
    inputTokens: sum((r) => r.inputTokens),
    outputTokens: sum((r) => r.outputTokens),
    costUsd: sum((r) => r.costUsd),
    durationMs: Date.now() - started,
  };
  await logRun(db, {
    kind: "review",
    repo: index?.repo,
    durationMs: result.durationMs,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    costUsd: result.costUsd,
    ok: reviewers.every((r) => r.ok),
    detail: {
      model: config.model,
      auth: config.auth.mode,
      repoRoot: change.repoRoot,
      base: change.base,
      head: change.head,
      baseCommit: change.baseCommit,
      headCommit: change.headCommit,
      files: change.files.length,
      added: change.added,
      deleted: change.deleted,
      searchAvailable: result.searchAvailable,
      plan: prepared.plan,
      review: { counts: synthesis.counts, issues: synthesis.issues, leftOut: synthesis.leftOut.length },
      reviewers: reviewers.map((r) => ({
        reviewer: r.reviewer,
        ok: r.ok,
        error: r.error,
        findings: r.findings,
        dropped: r.dropped,
        toolCalls: r.toolCalls,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        costUsd: r.costUsd,
        durationMs: r.durationMs,
      })),
    },
  });

  const summary =
    `${change.base} (${change.baseCommit.slice(0, 7)}) -> ${change.head} (${change.headCommit.slice(0, 7)}): ` +
    `${change.files.length} files, +${change.added} -${change.deleted}`;
  await deps.tracer?.({
    repo: index?.repo ?? change.repoRoot,
    model: config.model,
    startedAt: started,
    endedAt: started + result.durationMs,
    input: summary,
    output: markdown,
    ok: reviewers.every((r) => r.ok),
    metadata: {
      auth: config.auth.mode,
      files: change.files.length,
      added: change.added,
      deleted: change.deleted,
      issues: synthesis.issues.length,
      left_out: synthesis.leftOut.length,
      tool_calls_allowed: prepared.plan.toolCalls,
      search_available: result.searchAvailable,
    },
    // The reviewers start together; each ends after its own duration.
    reviewers: reviewers.map((r) => ({
      name: r.reviewer,
      startedAt: reviewersStarted,
      endedAt: reviewersStarted + r.durationMs,
      ok: r.ok,
      input: `${r.reviewer} review of ${summary}`,
      output: r.ok ? JSON.stringify(r.findings) : `FAILED: ${r.error}`,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
      metadata: { findings: r.findings.length, dropped: r.dropped.length, tool_calls: r.toolCalls.length },
    })),
    synthesizer: {
      name: "synthesizer",
      startedAt: synthesisStarted,
      endedAt: synthesisEnded,
      ok: true,
      input: `${reviewers.reduce((n, r) => n + r.findings.length, 0)} findings, minimum confidence ${synthesis.minConfidence}`,
      output: JSON.stringify({ counts: synthesis.counts, leftOut: synthesis.leftOut.length }),
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      metadata: { issues: synthesis.issues.length, left_out: synthesis.leftOut.length, model_call: false },
    },
  });
  return result;
}

/**
 * What each reviewer did, one block per reviewer: for the person running the
 * review, not part of the review itself.
 */
export function describeReviewers(result: ReviewResult): string {
  const out: string[] = [];
  for (const reviewer of result.reviewers) {
    out.push(
      `${reviewer.reviewer} reviewer: ` +
        (reviewer.ok
          ? `${reviewer.findings.length} finding${reviewer.findings.length === 1 ? "" : "s"}` +
            (reviewer.dropped.length > 0 ? `, ${reviewer.dropped.length} dropped` : "")
          : `FAILED: ${reviewer.error}`) +
        `, ${reviewer.inputTokens} in / ${reviewer.outputTokens} out tokens, $${reviewer.costUsd.toFixed(4)}, ` +
        `${(reviewer.durationMs / 1000).toFixed(1)}s`,
    );
    for (const finding of reviewer.findings) {
      out.push(
        `  [${finding.severity}] ${finding.file}:${finding.line}  ${finding.title}  (confidence ${finding.confidence.toFixed(2)})`,
      );
    }
    for (const dropped of reviewer.dropped) {
      out.push(`  dropped (${dropped.reason}): ${JSON.stringify(dropped.raw).slice(0, 200)}`);
    }
    if (reviewer.toolCalls.length > 0) out.push(`  tool calls: ${reviewer.toolCalls.join("; ").slice(0, 400)}`);
  }
  return out.join("\n");
}

/** The whole review as data: what was reviewed, the merged issues, and what was left out. */
export function reviewAsJson(config: Config, result: ReviewResult): unknown {
  const { change, synthesis } = result;
  return {
    change: {
      repoRoot: change.repoRoot,
      base: change.base,
      head: change.head,
      baseCommit: change.baseCommit,
      headCommit: change.headCommit,
      mergeBase: change.mergeBase,
      files: change.files.map((file) => ({ path: file.path, status: file.status, oldPath: file.oldPath })),
      skipped: change.skipped,
      added: change.added,
      deleted: change.deleted,
    },
    model: config.model,
    minConfidence: synthesis.minConfidence,
    counts: synthesis.counts,
    issues: synthesis.issues,
    leftOut: synthesis.leftOut,
    reviewers: result.reviewers.map((r) => ({
      reviewer: r.reviewer,
      ok: r.ok,
      error: r.error,
      findings: r.findings.length,
      dropped: r.dropped,
      toolCalls: r.toolCalls,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
      durationMs: r.durationMs,
    })),
    searchAvailable: result.searchAvailable,
    costUsd: result.costUsd,
    durationMs: result.durationMs,
  };
}
