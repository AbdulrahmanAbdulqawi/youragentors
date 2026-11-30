// Whose money (decision D19, item G6): the Anthropic key is the owner's, so the model calls of people who sign in with
// GitHub are held to two more caps besides every run's own and the screen's month:
//   - each person's own month, DEVCREW_MAX_USD_PER_PERSON_MONTH ($5.00 unless set);
//   - all people together, half of DEVCREW_MAX_USD_PER_MONTH, so the other half is always the owner's.
// A blocked person may spend nothing, so a job of theirs that is still running stops at its next model call.
//
// It is held in one place: the screen hands a person's work a CallModel that checks, reserves and records their money
// around every call (personCallModel). The crew's own code needs to know nothing about people, so no part of it can
// forget them; a check in src/boundaries.test.ts keeps the screen from handing out the owner's CallModel instead.

import type { CallModel } from "./agent.ts";
import { ModelError } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { isBlocked } from "./people.ts";

/** The part of the screen's month that all people who sign in with GitHub may spend together (decision D19, G-D2). */
export const PEOPLE_SHARE = 0.5;

/** The start of the next calendar month (UTC), when every month's limit starts again, in words: "1 December". */
export function startsAgain(now: Date): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return `1 ${next.toLocaleString("en-GB", { month: "long", timeZone: "UTC" })}`;
}

/** What a person, and all people together, have spent this calendar month (UTC), from the people's own ledger. */
export async function personSpend(db: Db, owner: string): Promise<{ person: number; people: number }> {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(cost_usd) FILTER (WHERE owner = $1), 0) AS person, COALESCE(SUM(cost_usd), 0) AS people
       FROM person_spend
      WHERE at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [owner],
  );
  const row = rows[0] as { person?: string | number; people?: string | number } | undefined;
  return { person: Number(row?.person ?? 0), people: Number(row?.people ?? 0) };
}

/** Each person's spending this month, the most first, with their login: what the owner's History shows (G6). */
export async function spendByPerson(db: Db): Promise<{ owner: string; login: string | null; usd: number }[]> {
  const { rows } = await db.query(
    `SELECT s.owner, p.login, SUM(s.cost_usd) AS usd
       FROM person_spend s LEFT JOIN people p ON s.owner = 'github:' || p.github_id::text
      WHERE s.at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      GROUP BY s.owner, p.login ORDER BY usd DESC`,
  );
  return (rows as { owner: string; login: string | null; usd: string | number }[]).map((r) => ({ owner: r.owner, login: r.login, usd: Number(r.usd) }));
}

/**
 * What a person may still spend now, or a BudgetError in plain words: blocked, their own month used up, or the people's
 * share of the screen's month used up. Pure, from what was spent.
 */
export function personLeftUsd(
  budget: Pick<Config["budget"], "maxUsdPerPersonMonth" | "maxUsdPerMonth">,
  spent: { person: number; people: number },
  now: Date,
): number {
  const ownLeft = budget.maxUsdPerPersonMonth - spent.person;
  if (ownLeft <= 0) {
    throw new BudgetError(`Your monthly limit of $${budget.maxUsdPerPersonMonth.toFixed(2)} is used up. It starts again on ${startsAgain(now)}. No model call was made.`);
  }
  const shareLeft = budget.maxUsdPerMonth * PEOPLE_SHARE - spent.people;
  if (shareLeft <= 0) {
    throw new BudgetError(
      `This screen's share for people who sign in with GitHub is used up this month. It starts again on ${startsAgain(now)}. No model call was made.`,
    );
  }
  return Math.min(ownLeft, shareLeft);
}

/** Keeps what one model call made for a person cost: their month, and the people's share, count it. */
export async function recordPersonSpend(db: Db, owner: string, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  await db.query("INSERT INTO person_spend (owner, cost_usd) VALUES ($1, $2)", [owner, usd]);
}

/**
 * The money of everyone who signs in with GitHub, for one screen. `callModelFor(owner)` is the CallModel for work done
 * for that owner key: the owner's own ("owner") as it is; a person's ("github:<id>") checked before every call
 * (blocked, their month, the people's share), its cap lowered to what is left minus what calls already running have
 * reserved, and its cost recorded after, also when it fails part-way. It never raises a call's cap, so the run's own
 * cap and the screen's month, which the caller already applied, still hold.
 */
export function createPersonMoney(deps: { db: Db; config: () => Config; callModel: CallModel; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  /** What calls running now have been allowed, per person and for all people: two calls at once cannot both spend the rest. */
  const reserved = new Map<string, number>();
  const reservedAll = () => [...reserved.values()].reduce((sum, usd) => sum + usd, 0);

  async function callForPerson(owner: string, request: Parameters<CallModel>[0]): ReturnType<CallModel> {
    const githubId = Number(owner.slice("github:".length));
    if (await isBlocked(deps.db, githubId)) throw new BudgetError("This GitHub account is blocked on this screen. No model call was made.");
    const spent = await personSpend(deps.db, owner);
    const config = deps.config();
    const mine = reserved.get(owner) ?? 0;
    const left = personLeftUsd(config.budget, { person: spent.person + mine, people: spent.people + reservedAll() }, now());
    const allowed = Math.min(request.maxUsd, left);
    reserved.set(owner, mine + allowed);
    try {
      const response = await deps.callModel({ ...request, maxUsd: allowed });
      await recordPersonSpend(deps.db, owner, response.costUsd);
      return response;
    } catch (error) {
      if (error instanceof ModelError) await recordPersonSpend(deps.db, owner, error.costUsd);
      throw error;
    } finally {
      const after = (reserved.get(owner) ?? 0) - allowed;
      if (after > 1e-9) reserved.set(owner, after);
      else reserved.delete(owner);
    }
  }

  return {
    callModelFor(owner: string): CallModel {
      if (owner === "owner") return deps.callModel;
      if (!/^github:[1-9][0-9]*$/.test(owner)) throw new Error(`"${owner}" is not whose work this can be.`);
      return (request) => callForPerson(owner, request);
    },
    /** A person's month, for the header: spent and their cap. */
    async monthOf(owner: string): Promise<{ spentUsd: number; capUsd: number }> {
      return { spentUsd: (await personSpend(deps.db, owner)).person, capUsd: deps.config().budget.maxUsdPerPersonMonth };
    },
  };
}
