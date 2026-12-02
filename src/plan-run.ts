// Running a plan's approved specs side by side (v3, item 3.2, decision D4).
//
// Every spec is an ordinary `implement` run, its own agent, writing its own
// proposal. A spec that builds on others (decision D11, approved 2026-11-22)
// waits until they are done and ready, then starts from their proposals,
// stacked in DevCrew's own copy; the rest start from the base. They run two
// at a time under one total: the smaller of
// DEVCREW_MAX_USD_PER_PLAN and what is left of the month when the plan starts.
// Before a spec starts, its whole allowance (its worst case) is reserved from
// that total; when it ends, what it did not spend is given back. So however
// the runs overlap, the reservations, and with them the money spent, never
// pass the total. A spec that fails is recorded and the others go on.

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ActivityLine } from "./activity.ts";
import type { CheckpointStore } from "./checkpoint.ts";
import type { LiveTests } from "./test-progress.ts";
import { BudgetError, spentThisMonth } from "./budget.ts";
import type { Config } from "./config.ts";
import { type ImplementDeps, type ImplementOutcome, planImplement, type PlannedImplement, runImplement } from "./implement.ts";
import type { PlanIndex } from "./planner.ts";
import type { StackedPatch } from "./pr-branch.ts";
import type { BuiltOnLink, ChainLink } from "./proposals.ts";
import { loadSpec, type Spec, SpecError } from "./spec.ts";

/**
 * Reads a plan folder written by implement-plan. A spec is run only when a
 * person approved it (its "draft" line is deleted and it is a valid spec). A
 * spec that builds on others runs after them, on their proposals (D11).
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
    // A spec that builds on others runs after them, on their proposals (decision D11).
    const after = (Array.isArray(entry.after) ? entry.after : []).map((n) => String(index.specs.find((s) => s.number === n)?.file ?? `spec-${n}.json`));
    try {
      run.push({ name, spec: await loadSpec(path.join(folder, name)), ...(after.length > 0 ? { after } : {}) });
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
  /**
   * The names of the specs it builds on (decision D11): it starts when they are done and ready, from their proposals
   * stacked on the base, as its own agent. Empty or absent: it starts from the base, in parallel with the others.
   */
  after?: string[];
}

export type ItemResult =
  | { name: string; state: "done"; outcome: ImplementOutcome; folder?: string; allowanceUsd: number; stackedOn?: string[]; builtOn?: BuiltOnLink[] }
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

/**
 * A ready proposal of a spec not in the run, to build on: its patch, its folder, and the exact proposals it was itself
 * built on, bottom first (2026-11-23). They are stacked under it, so a spec built on spec 4 gets 1, 3 and 4.
 */
export interface EarlierProposal {
  patch: string;
  proposalId: string;
  chain?: readonly ChainLink[];
}

export interface PlanRunDeps extends Omit<ImplementDeps, "config"> {
  config: Config;
  repoPath: string;
  base: string;
  /**
   * Writes the proposal folder; returns its id. A failure here is that spec's failure only. `builtOn`: the exact
   * proposals it was built on, bottom first (its family tree, 2026-11-23); empty for one built on the base alone.
   */
  save?: (item: PlanItem, planned: PlannedImplement, outcome: ImplementOutcome, builtOn: BuiltOnLink[]) => Promise<string>;
  concurrency?: number;
  /**
   * Makes the starting point of a spec that builds on others: the base with their patches applied in order, in
   * DevCrew's own copy (src/pr-branch.ts stackProposals). Without it, such a spec cannot run.
   */
  stack?: (patches: StackedPatch[]) => Promise<{ repoRoot: string; commit: string }>;
  /**
   * Ready proposals of specs this run builds on but does not run, by name: each of exactly that spec, on this base,
   * built on nothing else (asked for by Abdulrahman, 2026-11-22: re-run spec 2 without paying for spec 1 again).
   * A spec whose parent is neither in the run nor here is skipped.
   */
  earlier?: ReadonlyMap<string, EarlierProposal>;
  /** Why a spec this run builds on but does not run has no proposal in `earlier`, by name: said when its child is skipped. */
  earlierMissing?: ReadonlyMap<string, string>;
  /**
   * Where each spec saves its steps, and reads those of a run that was cut off, to carry on from (src/checkpoint.ts,
   * 2026-11-22). Without it, every spec starts from the beginning.
   */
  checkpointFor?: (item: PlanItem) => CheckpointStore;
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
      // Each spec's test step, named by its spec: two can be testing at once.
      onTests: deps.onTests && ((live: LiveTests) => deps.onTests!({ ...live, agent: item.name })),
      onSpent: (usd: number) => {
        live.set(item.name, usd);
        tellSpent();
      },
    };
    // Planning calls no model, so a failure there spends nothing. If the run itself
    // throws, what it spent is not known here, so its whole allowance counts as spent.
    let cost = 0;
    try {
      // A spec that builds on others starts from their proposals, stacked in DevCrew's own copy (decision D11).
      const chain = ancestors(i);
      const before = earlierChain(i);
      let repoPath = deps.repoPath;
      let base = deps.base;
      if (chain.length + before.length > 0) {
        if (!deps.stack) throw new Error("it builds on other specs, and this run cannot stack proposals");
        // Earlier proposals first: each was built on the base alone, so nothing of this run comes under them.
        const patches = [
          ...before.map((link) => ({ name: link.spec, patch: link.patch })),
          ...chain.map((j) => {
            const r = results[j];
            return { name: items[j]!.name, patch: r?.state === "done" ? (r.outcome.patch ?? "") : "" };
          }),
        ];
        const stacked = await deps.stack(patches);
        repoPath = stacked.repoRoot;
        base = stacked.commit;
        log(`STACK ${item.name}: on ${[...before.map((l) => `${l.spec} (its earlier proposal ${l.proposalId})`), ...chain.map((j) => items[j]!.name)].join(", ")}`);
      }
      const planned = await planImplement({ ...own, searchAvailable: deps.index !== undefined, ...(deps.index ? { project: deps.index.repo } : {}) }, repoPath, base, item.spec);
      cost = allowanceUsd;
      const outcome = await runImplement({ ...own, checkpoint: deps.checkpointFor?.(item) }, item.spec, planned);
      cost = outcome.costUsd;
      let folder: string | undefined;
      try {
        // Its family tree: the earlier proposals, then those of this run it was stacked on, each by its folder.
        const builtOn = [
          ...before.map(({ spec, proposalId }) => ({ spec, proposalId })),
          ...chain.map((j) => {
            const r = results[j];
            return { spec: items[j]!.name, proposalId: r?.state === "done" ? (r.folder ?? "") : "" };
          }),
        ];
        folder = deps.save ? await deps.save(item, planned, outcome, builtOn.every((l) => l.proposalId !== "") ? builtOn : []) : undefined;
        if (builtOn.length > 0 && builtOn.every((l) => l.proposalId !== "")) builtOnOf.set(i, builtOn);
      } catch (error) {
        throw new Error(`its proposal could not be saved: ${(error as Error).message}`);
      }
      const stackedOn = [...earlierOf(i), ...ancestors(i).map((j) => items[j]!.name)];
      const builtOn = builtOnOf.get(i);
      results[i] = { name: item.name, state: "done", outcome, folder, allowanceUsd, ...(stackedOn.length > 0 ? { stackedOn } : {}), ...(builtOn ? { builtOn } : {}) };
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

  const index = new Map(items.map((item, i) => [item.name, i] as const));
  /** Every spec this one builds on, directly or through others, in plan order. */
  const ancestors = (i: number): number[] => {
    const seen = new Set<number>();
    const visit = (j: number) => {
      for (const name of items[j]!.after ?? []) {
        const k = index.get(name);
        if (k !== undefined && !seen.has(k)) {
          seen.add(k);
          visit(k);
        }
      }
    };
    visit(i);
    return [...seen].sort((a, b) => a - b);
  };
  /** The specs not in this run that this one builds on, directly or through specs in the run: their earlier proposals, in plan order. */
  const earlierOf = (i: number): string[] => {
    const names = new Set<string>();
    for (const j of [i, ...ancestors(i)]) {
      for (const name of items[j]!.after ?? []) if (!index.has(name) && deps.earlier?.has(name)) names.add(name);
    }
    const number = (name: string) => Number(/(\d+)/.exec(name)?.[1] ?? 0);
    return [...names].sort((a, b) => number(a) - number(b));
  };
  /**
   * The earlier proposals to stack under this spec, bottom first: for each spec of earlierOf, the chain it was built
   * on and then itself, each proposal once. The same spec from two different proposals cannot be stacked: it throws.
   */
  const earlierChain = (i: number): ChainLink[] => {
    const links: ChainLink[] = [];
    for (const name of earlierOf(i)) {
      const e = deps.earlier!.get(name)!;
      for (const link of [...(e.chain ?? []), { spec: name, proposalId: e.proposalId, patch: e.patch }]) {
        const same = links.find((l) => l.spec === link.spec);
        if (same && same.proposalId !== link.proposalId) {
          throw new Error(`it would be built on ${link.spec} twice, from the proposals ${same.proposalId} and ${link.proposalId}`);
        }
        if (!same) links.push(link);
      }
    }
    return links;
  };
  const builtOnOf = new Map<number, BuiltOnLink[]>();
  const isReady = (j: number) => {
    const r = results[j];
    return r?.state === "done" && r.outcome.status === "ready";
  };
  const started = new Set<number>();
  /**
   * The next spec that can start: one whose specs it builds on are all done and ready. A spec that builds on one
   * that ended any other way, or on one not in this run, is skipped with why. "wait": something it needs is running.
   */
  const pick = (): number | "wait" | "done" => {
    let waiting = false;
    for (let i = 0; i < items.length; i++) {
      if (started.has(i)) continue;
      // A parent not in this run counts as ready when an earlier ready proposal of it is given.
      const parents = (items[i]!.after ?? []).filter((name) => index.has(name) || !deps.earlier?.has(name)).map((name) => ({ name, at: index.get(name) }));
      const missing = parents.find((p) => p.at === undefined);
      const failed = parents.find((p) => p.at !== undefined && results[p.at] !== undefined && !isReady(p.at));
      if (missing || failed) {
        started.add(i);
        const reason = missing
          ? `it builds on ${missing.name}, which is not in this run, and ${deps.earlierMissing?.get(missing.name) ?? "it has no ready proposal on this base to build on"}`
          : `it builds on ${failed!.name}, which did not end ready, so there is nothing sound to build on`;
        results[i] = { name: items[i]!.name, state: "skipped", reason };
        log(`SKIPPED ${items[i]!.name}: ${reason}`);
        wake();
        continue;
      }
      if (parents.every((p) => isReady(p.at!))) return i;
      waiting = true;
    }
    if (waiting && active === 0) {
      // Nothing is running that could unblock them: they wait for each other in a circle.
      for (let i = 0; i < items.length; i++) {
        if (started.has(i)) continue;
        started.add(i);
        results[i] = { name: items[i]!.name, state: "skipped", reason: "the specs it builds on wait for it too, in a circle" };
        log(`SKIPPED ${items[i]!.name}: ${(results[i] as { reason: string }).reason}`);
      }
      wake();
      return "done";
    }
    return waiting ? "wait" : "done";
  };
  /** Specs picked and not finished: unlike `running`, counted from the moment a lane picks one. */
  let active = 0;
  const lane = async () => {
    for (;;) {
      const i = pick();
      if (i === "done") return;
      if (i === "wait") {
        await new Promise<void>((resolve) => waiters.push(resolve));
        continue;
      }
      started.add(i);
      active++;
      try {
        await runOne(i);
      } finally {
        active--;
        wake();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? PLAN_CONCURRENCY, items.length) }, lane));
  return { totalUsd, spentUsd: spent, items: results, peakReservedUsd, peakRunning };
}
