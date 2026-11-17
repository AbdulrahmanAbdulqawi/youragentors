// Hard budget caps. Every model call asks here first; there is no code path
// to Claude that skips this (see CLAUDE.md).

import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { costOf, maxTokens, type Price } from "./pricing.ts";

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

/** USD spent by all runs since the start of the current calendar month (UTC). */
export async function spentThisMonth(db: Db): Promise<number> {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM runs
     WHERE started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
  );
  return Number(rows[0].spent);
}

/**
 * The most a run may spend right now: the per-run cap, or what is left of the
 * month if that is less. Throws when the month is already used up.
 */
export function allowanceForRun(
  budget: Pick<Config["budget"], "maxUsdPerRun" | "maxUsdPerMonth">,
  spent: number,
): number {
  const left = budget.maxUsdPerMonth - spent;
  if (left <= 0) {
    throw new BudgetError(
      `Monthly budget cap reached: $${spent.toFixed(4)} spent of $${budget.maxUsdPerMonth.toFixed(2)}. ` +
        "No model call was made. Raise DEVCREW_MAX_USD_PER_MONTH or wait for next month.",
    );
  }
  return Math.min(budget.maxUsdPerRun, left);
}

export interface RunShape {
  /** The most this run may cost, from allowanceForRun. */
  allowanceUsd: number;
  price: Price;
  /** UTF-8 bytes of the system prompt plus the first user message. */
  promptBytes: number;
  /** The most bytes one search result may hold. */
  searchBytes: number;
  /** The model's output limit per turn, thinking included. */
  maxOutputTokens: number;
  /** How many searches the configuration asks for. */
  maxSearches: number;
}

/**
 * The worst a run can cost if the model uses every search and its whole output
 * limit on every turn, with nothing read from the prompt cache. It is a bound
 * on what DevCrew itself sends; anything the SDK adds on top is caught while
 * the run is in flight (see agent.ts).
 */
export function worstCaseUsd(
  shape: Omit<RunShape, "allowanceUsd" | "maxSearches">,
  searches: number,
): number {
  const { price, maxOutputTokens } = shape;
  let context = 0; // tokens already sent on an earlier turn
  let fresh = maxTokens(shape.promptBytes); // tokens sent for the first time this turn
  let cost = 0;
  // One turn per search, plus the turn that answers.
  for (let turn = 0; turn <= searches; turn++) {
    cost += costOf({ input: context, cacheWrite: fresh, cacheRead: 0, output: maxOutputTokens }, price);
    context += fresh;
    // The next turn re-sends everything, plus this turn's output and a search result.
    fresh = maxOutputTokens + maxTokens(shape.searchBytes);
  }
  return cost;
}

/**
 * How many searches this run may have: as many as configured, fewer if the
 * worst case would not fit the allowance. Throws when not even a run with no
 * searches fits, so the decision is made before any model call.
 */
export function planRun(shape: RunShape): { searches: number; worstCaseUsd: number } {
  for (let searches = shape.maxSearches; searches >= 0; searches--) {
    const worst = worstCaseUsd(shape, searches);
    if (worst <= shape.allowanceUsd) return { searches, worstCaseUsd: worst };
  }
  throw new BudgetError(
    `This question cannot be guaranteed to stay under $${shape.allowanceUsd.toFixed(4)}: even with no ` +
      `searches its worst case is $${worstCaseUsd(shape, 0).toFixed(4)}. No model call was made. ` +
      "Raise DEVCREW_MAX_USD_PER_RUN, lower DEVCREW_TOP_K, or use a cheaper DEVCREW_MODEL.",
  );
}

/**
 * The most a review may spend right now: the per-review cap, or what is left
 * of the month if that is less. Throws when the month is already used up.
 */
export function allowanceForReview(
  budget: Pick<Config["budget"], "maxUsdPerReview" | "maxUsdPerMonth">,
  spent: number,
): number {
  return allowanceForRun(
    { maxUsdPerRun: budget.maxUsdPerReview, maxUsdPerMonth: budget.maxUsdPerMonth },
    spent,
  );
}

/**
 * How a review's allowance is divided. Three reviewers read the diff; a tenth
 * is held back for the synthesizer.
 */
export const REVIEW_SPLIT = { reviewers: 3, reviewerShare: 0.3, synthesizerShare: 0.1 } as const;

export interface ReviewShape {
  /** The most this review may cost, from allowanceForReview. */
  allowanceUsd: number;
  price: Price;
  /** UTF-8 bytes of a reviewer's system prompt plus the rendered diff. */
  promptBytes: number;
  /** The most bytes one tool result may hold. */
  toolBytes: number;
  maxOutputTokens: number;
  /** How many tool calls a reviewer is configured to make. */
  maxToolCalls: number;
}

export interface ReviewPlan {
  /** What each reviewer may spend. */
  reviewerUsd: number;
  /** What is held back for the synthesizer. */
  synthesizerUsd: number;
  /** Tool calls each reviewer gets; fewer than configured when the budget is tight. */
  toolCalls: number;
  /** The most one reviewer can cost with every tool call and full output on every turn. */
  reviewerWorstCaseUsd: number;
  /** The most the whole review can cost. */
  worstCaseUsd: number;
}

/**
 * Decides, before any model call, what each reviewer gets. A reviewer's
 * prompt holds the whole diff, so a diff that is too large for one reviewer's
 * share cannot be reviewed at all, and that is refused here.
 */
export function planReview(shape: ReviewShape): ReviewPlan {
  const reviewerUsd = shape.allowanceUsd * REVIEW_SPLIT.reviewerShare;
  const synthesizerUsd = shape.allowanceUsd * REVIEW_SPLIT.synthesizerShare;
  const run = { ...shape, searchBytes: shape.toolBytes };
  for (let toolCalls = shape.maxToolCalls; toolCalls >= 0; toolCalls--) {
    const worst = worstCaseUsd(run, toolCalls);
    if (worst <= reviewerUsd) {
      return {
        reviewerUsd,
        synthesizerUsd,
        toolCalls,
        reviewerWorstCaseUsd: worst,
        worstCaseUsd: worst * REVIEW_SPLIT.reviewers + synthesizerUsd,
      };
    }
  }
  // The largest prompt one reviewer's share covers, with no tool calls.
  const outputUsd = (shape.maxOutputTokens * shape.price.output) / 1_000_000;
  const maxPromptTokens = Math.max(0, ((reviewerUsd - outputUsd) / shape.price.cacheWrite) * 1_000_000);
  throw new BudgetError(
    `This change is too large to review within $${shape.allowanceUsd.toFixed(2)}. Each reviewer reads the ` +
      `whole diff and has $${reviewerUsd.toFixed(2)} of that; this diff is ${shape.promptBytes.toLocaleString("en-US")} bytes ` +
      `(up to ${maxTokens(shape.promptBytes).toLocaleString("en-US")} tokens), which could cost a reviewer ` +
      `$${worstCaseUsd(run, 0).toFixed(2)}. The largest that fits is about ` +
      `${Math.floor(maxPromptTokens * 2).toLocaleString("en-US")} bytes. No model call was made. ` +
      "Review a smaller range, raise DEVCREW_MAX_USD_PER_REVIEW, or use a cheaper DEVCREW_MODEL.",
  );
}
