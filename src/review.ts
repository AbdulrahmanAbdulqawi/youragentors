// The review command. So far it reads the change and plans the budget; the
// reviewers and the synthesizer are added by v1 items 3 to 5 (PROGRESS.md).

import { MAX_OUTPUT_TOKENS } from "./agent.ts";
import { allowanceForReview, planReview, type ReviewPlan } from "./budget.ts";
import type { Config } from "./config.ts";
import { type Change, renderChange } from "./diff.ts";
import { maxTokens, priceFor, utf8Bytes } from "./pricing.ts";

/** Tool calls a reviewer may make when the budget allows all of them. */
export const REVIEW_TOOL_CALLS = 4;
/** The most bytes one tool result may hold; the budget plan relies on it. */
export const REVIEW_TOOL_BYTES = 9000;
/**
 * Room reserved for a reviewer's instructions when sizing a review. The real
 * prompt is measured once the reviewers exist; until then this stands in.
 */
const INSTRUCTION_BYTES = 6000;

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
export function prepareReview(config: Config, change: Change, spentThisMonth: number): PreparedReview {
  const rendered = renderChange(change.files);
  const promptBytes = INSTRUCTION_BYTES + utf8Bytes(rendered);
  const allowanceUsd = allowanceForReview(config.budget, spentThisMonth);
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
    `  synthesizer: $${plan.synthesizerUsd.toFixed(2)} held back`,
    `  whole review, worst case: $${plan.worstCaseUsd.toFixed(4)}`,
  );
  return out.join("\n");
}
