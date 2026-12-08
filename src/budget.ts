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

/** A run's kind as the History page names it. Project reads and test boxes cost nothing and are left out. */
const SPEND_KIND: Record<string, string> = {
  review: "reviews",
  implement: "changes",
  // A suggested note for a change's next fix round (2026-11-23): part of making the change.
  "fix-advice": "changes",
  ask: "questions",
  // The same answer in plain words, for someone who does not read code (2026-11-30): part of the question.
  "ask-plain": "questions",
  "implement-plan": "plans and specs",
  "implement-spec": "plans and specs",
  // The project's way (W3): reading how a project writes code, after Add or Refresh.
  conventions: "reading projects",
};
/** Runs that belong to none of your projects: DevCrew testing itself (the golden sets, fixtures). */
export const OWN_TESTS = "DevCrew's own tests";

export interface SpendRow {
  kind: string;
  /** The UTC day it started, YYYY-MM-DD. */
  day: string;
  /** Whether it belongs to one of your projects. */
  yours: boolean;
  usd: number;
  runs: number;
}
export interface MonthSpend {
  /** The month, YYYY-MM (UTC), as the monthly cap counts it. */
  month: string;
  totalUsd: number;
  /** Spend and runs per kind, dearest first; DevCrew's own test runs as one kind of their own. */
  byKind: { kind: string; usd: number; runs: number }[];
  /** The last seven days, oldest first, ending today: what each cost. */
  perDay: { day: string; usd: number }[];
}

/**
 * This month's spending from the run log, as the History page shows it (asked for by Abdulrahman, 2026-11-22): per
 * kind of run, and per day over the last seven days (which may reach into last month). A pure function of the rows.
 */
export function monthSpendFrom(rows: readonly SpendRow[], now: Date): MonthSpend {
  const month = now.toISOString().slice(0, 7);
  const byKind = new Map<string, { usd: number; runs: number }>();
  let totalUsd = 0;
  for (const row of rows) {
    if (!row.day.startsWith(month)) continue;
    totalUsd += row.usd;
    const kind = row.yours ? SPEND_KIND[row.kind] : OWN_TESTS;
    if (!kind) continue;
    const seen = byKind.get(kind) ?? { usd: 0, runs: 0 };
    seen.usd += row.usd;
    seen.runs += row.runs;
    byKind.set(kind, seen);
  }
  const perDay = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6 + i)).toISOString().slice(0, 10);
    return { day, usd: rows.filter((r) => r.day === day).reduce((sum, r) => sum + r.usd, 0) };
  });
  return {
    month,
    totalUsd,
    byKind: [...byKind].map(([kind, v]) => ({ kind, ...v })).sort((a, b) => b.usd - a.usd),
    perDay,
  };
}

/**
 * This month's spending, and the last seven days', for every project or only the one named. Runs are matched to
 * projects by repo_id; the name only finds the project's id (step 2 of names unique per owner).
 */
export async function spendThisMonth(db: Db, project: string | undefined, now = new Date()): Promise<MonthSpend> {
  const { rows } = await db.query(
    `SELECT kind, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            (repo_id IS NOT NULL AND repo_id IN (SELECT id FROM repos)) AS yours,
            SUM(cost_usd) AS usd, COUNT(*) AS runs
       FROM runs
      WHERE started_at >= LEAST(date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC'), date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') - interval '6 days') AT TIME ZONE 'UTC'
        AND ($2::text IS NULL OR repo_id = (SELECT id FROM repos WHERE name = $2))
      GROUP BY 1, 2, 3`,
    [now.toISOString(), project ?? null],
  );
  return monthSpendFrom(
    rows.map((r: { kind: string; day: string; yours: boolean; usd: string; runs: string }) => ({ kind: r.kind, day: r.day, yours: r.yours, usd: Number(r.usd), runs: Number(r.runs) })),
    now,
  );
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
 * Tokens the SDK may add to a request beyond what DevCrew sends: the tool
 * definitions and its own framing, measured at under 2,000. Also the room
 * allowed on every later turn for anything the SDK slips in.
 */
export const SDK_OVERHEAD_TOKENS = 3000;

/** Tokens the SDK adds around one tool call and its result: measured at about 55. */
export const TOOL_FRAMING_TOKENS = 200;

/** What one turn sent, as the stream reports it when the turn starts. */
export interface TurnInput {
  input: number;
  cacheWrite: number;
  cacheRead: number;
}

interface LedgerTurn extends TurnInput {
  /** Its real output, once the stream says the turn has finished. */
  output: number | undefined;
  /** DevCrew's bytes and tool results in the conversation when the turn started. */
  sentBytesAtStart: number;
  resultsAtStart: number;
}

/**
 * Holds one model call to its cap turn by turn (decision D12, v4 item B1).
 *
 * Instead of planning before the call for every turn at its worst, it counts
 * what each turn really cost and, before a tool's answer goes back, checks
 * that the turn reading it still fits what is left, at that turn's worst:
 * everything in the conversation written to the cache again (nothing read
 * from it) and the full output limit. A turn still running counts with its
 * full output limit. So the cap is never passed, and a call gets every turn
 * the money really allows. Pure: callClaude feeds it from the stream.
 */
export class TurnLedger {
  readonly maxUsd: number;
  readonly price: Price;
  readonly outputLimit: number;
  /** Bytes DevCrew has put in front of the model: the prompt, then each tool answer. */
  #sentBytes: number;
  #results = 0;
  readonly #turns: LedgerTurn[] = [];

  constructor(options: { maxUsd: number; price: Price; outputLimit: number; promptBytes: number }) {
    this.maxUsd = options.maxUsd;
    this.price = options.price;
    this.outputLimit = options.outputLimit;
    this.#sentBytes = options.promptBytes;
  }

  get turns(): number {
    return this.#turns.length;
  }

  /** Whether the latest turn has finished, so its real output is known. */
  get lastTurnFinished(): boolean {
    return this.#turns.at(-1)?.output !== undefined;
  }

  /**
   * The most input tokens the next turn can send, with `extraBytes` more of
   * DevCrew's content in `extraResults` more tool answers. Built on what the
   * last turn really sent: the next one sends that again, plus the model's
   * output, plus what DevCrew added since, plus room for the SDK.
   */
  nextInputTokens(extraBytes = 0, extraResults = 0): number {
    const last = this.#turns.at(-1);
    if (!last) return maxTokens(this.#sentBytes + extraBytes) + SDK_OVERHEAD_TOKENS;
    const received = last.input + last.cacheWrite + last.cacheRead;
    const newBytes = this.#sentBytes + extraBytes - last.sentBytesAtStart;
    const newResults = this.#results + extraResults - last.resultsAtStart;
    return (
      received +
      (last.output ?? this.outputLimit) +
      maxTokens(newBytes) +
      newResults * TOOL_FRAMING_TOKENS +
      SDK_OVERHEAD_TOKENS
    );
  }

  /** The most the next turn can cost: all of its input written to the cache, and the full output limit. */
  nextTurnWorstUsd(extraBytes = 0, extraResults = 0): number {
    return costOf(
      { input: 0, cacheWrite: this.nextInputTokens(extraBytes, extraResults), cacheRead: 0, output: this.outputLimit },
      this.price,
    );
  }

  /** What the turns so far are known to have cost: a running turn's output is not known yet. */
  spentUsd(): number {
    return this.#turns.reduce((sum, t) => sum + costOf({ ...t, output: t.output ?? 0 }, this.price), 0);
  }

  /** The most the turns so far can have cost: a running turn counts with its full output limit. */
  spentBoundUsd(): number {
    return this.#turns.reduce((sum, t) => sum + costOf({ ...t, output: t.output ?? this.outputLimit }, this.price), 0);
  }

  /** Whether the turn that reads `results` more tool answers, `bytes` in all, still fits the cap. */
  fits(bytes: number, results = 1): boolean {
    return this.spentBoundUsd() + this.nextTurnWorstUsd(bytes, results) <= this.maxUsd;
  }

  /**
   * A turn started. Returns false when it sent more than DevCrew's content
   * explains: something else is in the request, the bound above no longer
   * holds, and the call must stop.
   */
  startTurn(input: TurnInput): boolean {
    const bound = this.nextInputTokens();
    this.#turns.push({ ...input, output: undefined, sentBytesAtStart: this.#sentBytes, resultsAtStart: this.#results });
    return input.input + input.cacheWrite + input.cacheRead <= bound;
  }

  /** The latest turn finished with this many output tokens. */
  finishTurn(output: number): void {
    const last = this.#turns.at(-1);
    if (last) last.output = output;
  }

  /** Holds room for a tool answer of up to `bytes`, before it is made (answers can be made side by side). */
  reserve(bytes: number): void {
    this.#sentBytes += bytes;
    this.#results++;
  }

  /** The answer turned out `actual` bytes, where `reserved` were held. */
  settle(reserved: number, actual: number): void {
    this.#sentBytes += actual - reserved;
  }
}

/** An agent's plan when its money is checked turn by turn (decision D12). */
export interface TurnPlan {
  allowanceUsd: number;
  /** The ceiling on tool calls, or 0 when the allowance covers only an answer from the prompt. */
  toolCalls: number;
  /** The most the first turn can cost: the prompt written to the cache, and the full output limit. */
  firstTurnUsd: number;
}

/**
 * Plans an agent's call when its money is checked turn by turn (decision
 * D12): only the first turn is checked before the call, every later one while
 * it runs (TurnLedger, with the same arithmetic). The agent gets its tools,
 * up to `ceiling` calls, when the allowance also covers the turn that reads
 * one tool answer of `answerBytes`; otherwise none. Throws BudgetError, with
 * `refusal`'s words and no model call made, when not even the first turn fits.
 */
export function planByTurn(
  shape: { allowanceUsd: number; price: Price; promptBytes: number; outputLimit: number; answerBytes: number; ceiling: number },
  refusal: (firstTurnUsd: number) => string,
): TurnPlan {
  const ledger = new TurnLedger({
    maxUsd: shape.allowanceUsd,
    price: shape.price,
    outputLimit: shape.outputLimit,
    promptBytes: shape.promptBytes,
  });
  const firstTurnUsd = ledger.nextTurnWorstUsd();
  if (firstTurnUsd > shape.allowanceUsd) throw new BudgetError(refusal(firstTurnUsd));
  // The first turn at its worst, still running: then does reading one answer fit?
  ledger.startTurn({ input: 0, cacheWrite: ledger.nextInputTokens(), cacheRead: 0 });
  return { allowanceUsd: shape.allowanceUsd, toolCalls: ledger.fits(shape.answerBytes) ? shape.ceiling : 0, firstTurnUsd };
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
 * How a review's allowance is divided: equally between the three reviewers.
 * The synthesizer is plain code and costs nothing, so it has no share.
 */
export const REVIEW_SPLIT = { reviewers: 3, reviewerShare: 1 / 3 } as const;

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
  const run = { ...shape, searchBytes: shape.toolBytes };
  for (let toolCalls = shape.maxToolCalls; toolCalls >= 0; toolCalls--) {
    const worst = worstCaseUsd(run, toolCalls);
    if (worst <= reviewerUsd) {
      return {
        reviewerUsd,
        toolCalls,
        reviewerWorstCaseUsd: worst,
        worstCaseUsd: worst * REVIEW_SPLIT.reviewers,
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
      "Review a smaller range, raise DEVCREW_MAX_USD_PER_REVIEW, or use a cheaper DEVCREW_MODEL (or DEVCREW_REVIEW_MODEL_* for one reviewer).",
  );
}
