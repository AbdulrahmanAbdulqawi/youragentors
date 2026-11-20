// Running a plan's approved specs side by side (v3, item 3.2, decision D4).
//
// Every spec is an ordinary `implement` run on the same base, writing its own
// proposal. They run two at a time under one total: the smaller of
// DEVCREW_MAX_USD_PER_PLAN and what is left of the month when the plan starts.
// Before a spec starts, its whole allowance (its worst case) is reserved from
// that total; when it ends, what it did not spend is given back. So however
// the runs overlap, the reservations, and with them the money spent, never
// pass the total. A spec that fails is recorded and the others go on.

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ActivityLine } from "./activity.ts";
import { BudgetError, spentThisMonth } from "./budget.ts";
import type { Config } from "./config.ts";
import { type ImplementDeps, type ImplementOutcome, planImplement, type PlannedImplement, runImplement } from "./implement.ts";
import type { PlanIndex } from "./planner.ts";
import { loadSpec, type Spec, SpecError } from "./spec.ts";

/**
 * Reads a plan folder written by implement-plan. A spec is run only when a
 * person approved it (its "draft" line is deleted and it is a valid spec) and
 * it waits for no other spec: every proposal is built on the same base, so a
 * spec that needs another merged first is left for after that merge.
 */
export async function readPlanFolder(folder: string): Promise<{ run: PlanItem[]; notRun: { name: string; reason: string }[] }> {
  let index: PlanIndex;
  try {
    index = JSON.parse(await readFile(path.join(folder, "plan.json"), "utf8")) as PlanIndex;
  } catch (error) {
    throw new SpecError(path.join(folder, "plan.json"), [`it cannot be read as a plan: ${(error as Error).message}`]);
  }
  const run: PlanItem[] = [];
  const notRun: { name: string; reason: string }[] = [];
  for (const entry of index.specs ?? []) {
    const name = String(entry.file);
    if (!/^spec-\d+\.json$/.test(name)) {
      notRun.push({ name, reason: "not a spec file of this plan" });
      continue;
    }
    if (Array.isArray(entry.after) && entry.after.length > 0) {
      notRun.push({ name, reason: `it waits for spec ${entry.after.join(", ")} to be merged; run it after that, on the new base` });
      continue;
    }
    try {
      run.push({ name, spec: await loadSpec(path.join(folder, name)) });
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      notRun.push({ name, reason: `not approved: ${error.problems.join("; ")}` });
    }
  }
  return { run, notRun };
}

/** Specs that run at the same time (decision D4). */
export const PLAN_CONCURRENCY = 2;

export interface PlanItem {
  /** How the person knows it: "spec-2.json". */
  name: string;
  spec: Spec;
}

export type ItemResult =
  | { name: string; state: "done"; outcome: ImplementOutcome; folder?: string; allowanceUsd: number }
  | { name: string; state: "skipped"; reason: string }
  | { name: string; state: "error"; error: string; costUsd: number };

export interface PlanRunResult {
  totalUsd: number;
  spentUsd: number;
  items: ItemResult[];
  /** The most that was reserved at any one time; never more than totalUsd. */
  peakReservedUsd: number;
  /** The most specs that ran at once. */
  peakRunning: number;
}

export interface PlanRunDeps extends Omit<ImplementDeps, "config"> {
  config: Config;
  repoPath: string;
  base: string;
  /** Writes the proposal folder; returns where. A failure here is that spec's failure only. */
  save?: (item: PlanItem, planned: PlannedImplement, outcome: ImplementOutcome) => Promise<string>;
  concurrency?: number;
  /** Told when a spec starts and ends, for the terminal. */
  log?: (line: string) => void;
  // onActivity: each line comes with its spec's name in front. onSpent: what the whole plan has spent so far.
}

/**
 * Runs the specs, PLAN_CONCURRENCY at a time, in the order given, under one
 * total budget. A spec waits while the money it needs is reserved by others;
 * when nothing is running and it still does not fit, it is skipped as out of
 * budget. Throws only when the plan cannot start (the month is used up).
 */
export async function runPlanSpecs(deps: PlanRunDeps, items: PlanItem[]): Promise<PlanRunResult> {
  const { config } = deps;
  const log = deps.log ?? (() => {});
  const monthLeft = config.budget.maxUsdPerMonth - (await spentThisMonth(deps.db));
  if (monthLeft <= 0) {
    throw new BudgetError(
      `Monthly budget cap reached: $${config.budget.maxUsdPerMonth.toFixed(2)}. No model call was made. ` +
        "Raise DEVCREW_MAX_USD_PER_MONTH or wait for next month.",
    );
  }
  const totalUsd = Math.min(config.budget.maxUsdPerPlan, monthLeft);
  let reserved = 0;
  let spent = 0;
  let running = 0;
  let peakReservedUsd = 0;
  let peakRunning = 0;
  const results: ItemResult[] = new Array(items.length);
  // What each running spec has spent so far, for the person watching.
  const live = new Map<string, number>();
  const tellSpent = () => deps.onSpent?.(spent + [...live.values()].reduce((a, b) => a + b, 0));
  let waiters: (() => void)[] = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };

  /** Reserves this spec's allowance: the implement cap, or what is left of the total. Waits while others hold it. */
  const reserve = async (): Promise<number | undefined> => {
    for (;;) {
      const free = totalUsd - spent - reserved;
      // A full implement allowance, or, when nothing else could give money back, whatever is left.
      const want = Math.min(config.budget.maxUsdPerImplement, free);
      if (want > 0 && (want === config.budget.maxUsdPerImplement || running === 0)) {
        // Counted as running here, in the same step, so another lane cannot see it as idle.
        reserved += want;
        running++;
        peakReservedUsd = Math.max(peakReservedUsd, reserved);
        peakRunning = Math.max(peakRunning, running);
        return want;
      }
      if (running === 0) return undefined;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };

  const runOne = async (i: number) => {
    const item = items[i]!;
    const allowanceUsd = await reserve();
    if (allowanceUsd === undefined) {
      results[i] = { name: item.name, state: "skipped", reason: `out of the plan's budget: $${(totalUsd - spent).toFixed(2)} left of $${totalUsd.toFixed(2)}` };
      log(`SKIPPED ${item.name}: ${results[i].state === "skipped" ? results[i].reason : ""}`);
      return;
    }
    log(`START ${item.name}: up to $${allowanceUsd.toFixed(2)}`);
    // The run's own caps: this reservation is its implement cap.
    const own = {
      ...deps,
      config: { ...config, budget: { ...config.budget, maxUsdPerImplement: allowanceUsd } },
      onActivity: deps.onActivity && ((line: ActivityLine) => deps.onActivity!({ ...line, text: `${item.name}: ${line.text}` })),
      onSpent: (usd: number) => {
        live.set(item.name, usd);
        tellSpent();
      },
    };
    // Planning calls no model, so a failure there spends nothing. If the run itself
    // throws, what it spent is not known here, so its whole allowance counts as spent.
    let cost = 0;
    try {
      const planned = await planImplement({ ...own, searchAvailable: deps.index !== undefined }, deps.repoPath, deps.base, item.spec);
      cost = allowanceUsd;
      const outcome = await runImplement(own, item.spec, planned);
      cost = outcome.costUsd;
      let folder: string | undefined;
      try {
        folder = deps.save ? await deps.save(item, planned, outcome) : undefined;
      } catch (error) {
        throw new Error(`its proposal could not be saved: ${(error as Error).message}`);
      }
      results[i] = { name: item.name, state: "done", outcome, folder, allowanceUsd };
      log(`DONE ${item.name}: ${outcome.headline} ($${outcome.costUsd.toFixed(4)})`);
    } catch (error) {
      if (error instanceof BudgetError && cost === 0) {
        results[i] = { name: item.name, state: "skipped", reason: error.message };
        log(`SKIPPED ${item.name}: ${error.message}`);
      } else {
        results[i] = { name: item.name, state: "error", error: (error as Error).message, costUsd: cost };
        log(`ERROR ${item.name}: ${(error as Error).message}`);
      }
    } finally {
      // What it spent stays spent; the rest of its reservation goes back.
      spent += cost;
      live.delete(item.name);
      tellSpent();
      reserved -= allowanceUsd;
      running--;
      wake();
    }
  };

  let next = 0;
  const lane = async () => {
    while (next < items.length) await runOne(next++);
  };
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? PLAN_CONCURRENCY, items.length) }, lane));
  return { totalUsd, spentUsd: spent, items: results, peakReservedUsd, peakRunning };
}
