// Hard budget caps. Every model call asks here first; there is no code path
// to Claude that skips this (see CLAUDE.md).

import type { Config } from "./config.ts";
import type { Db } from "./db.ts";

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
