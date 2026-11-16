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
export function allowanceForRun(budget: Config["budget"], spent: number): number {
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
