// Whose money (decision D19, item G6): a person's model calls are held to their own month, to the people's half of
// the screen's month, and to nothing at all when blocked; the owner's are not; and what each call costs is kept.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type CallModel, ModelError, type ModelRequest } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { createPersonMoney, PEOPLE_SHARE, personLeftUsd, spendByPerson, startsAgain } from "./person-money.ts";

const config = parseConfig({ DEVCREW_MAX_USD_PER_MONTH: "20", DEVCREW_MAX_USD_PER_PERSON_MONTH: "5" });

/** A stand-in for the people's ledger and the blocked marks: enough for src/person-money.ts's queries. */
function ledger(spent: Record<string, number> = {}, blocked: number[] = []) {
  const rows = Object.entries(spent).map(([owner, usd]) => ({ owner, usd }));
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("SELECT blocked FROM people")) return { rows: blocked.includes(Number(params[0])) ? [{ blocked: true }] : [{ blocked: false }] };
      if (sql.includes("INSERT INTO person_spend")) {
        rows.push({ owner: String(params[0]), usd: Number(params[1]) });
        return { rows: [] };
      }
      if (sql.includes("GROUP BY s.owner")) {
        const by = new Map<string, number>();
        for (const r of rows) by.set(r.owner, (by.get(r.owner) ?? 0) + r.usd);
        return { rows: [...by].map(([owner, usd]) => ({ owner, login: `login-${owner.slice(7)}`, usd: String(usd) })).sort((a, b) => Number(b.usd) - Number(a.usd)) };
      }
      if (sql.includes("FROM person_spend")) {
        const person = rows.filter((r) => r.owner === params[0]).reduce((s, r) => s + r.usd, 0);
        return { rows: [{ person: String(person), people: String(rows.reduce((s, r) => s + r.usd, 0)) }] };
      }
      throw new Error(`The stand-in does not know this query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Db;
  return { db, rows };
}

/** A model that records each request and costs what it is told to. */
function model(cost = 0.05, wait = 0) {
  const asked: ModelRequest[] = [];
  const call: CallModel = async (request) => {
    asked.push(request);
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    return { text: "ok", inputTokens: 1, outputTokens: 1, costUsd: cost, apiDurationMs: 1 };
  };
  return { asked, call };
}

const request = (maxUsd: number) => ({ maxUsd }) as ModelRequest;
const now = new Date("2026-11-30T20:00:00Z");

test("a person at their own cap is refused before any model call, in plain words, and the owner is not held by it", async () => {
  const { db } = ledger({ "github:1": 5 });
  const m = model();
  const money = createPersonMoney({ db, config: () => config, callModel: m.call, now: () => now });
  await assert.rejects(money.callModelFor("github:1")(request(0.5)), (error: unknown) => {
    assert.ok(error instanceof BudgetError);
    assert.equal(error.message, "Your monthly limit of $5.00 is used up. It starts again on 1 December. No model call was made.");
    return true;
  });
  assert.equal(m.asked.length, 0, "no model call");
  // The owner's own work runs as it is: the same CallModel, no person's cap.
  assert.equal(money.callModelFor("owner"), m.call);
  await money.callModelFor("owner")(request(3));
  assert.equal(m.asked[0]!.maxUsd, 3);
  assert.throws(() => money.callModelFor("someone"), /is not whose work this can be/);
});

test("under their own cap, a person is refused once the people's half of the month is used, while the owner goes on", async () => {
  const { db } = ledger({ "github:2": 4, "github:3": 4, "github:4": 2 });
  const m = model();
  const money = createPersonMoney({ db, config: () => config, callModel: m.call, now: () => now });
  assert.equal(config.budget.maxUsdPerMonth * PEOPLE_SHARE, 10);
  await assert.rejects(money.callModelFor("github:5")(request(0.5)), /This screen's share for people who sign in with GitHub is used up this month\. It starts again on 1 December\./);
  assert.equal(m.asked.length, 0);
  await money.callModelFor("owner")(request(0.5));
  assert.equal(m.asked.length, 1, "the owner's half is always the owner's");
});

test("a blocked person spends nothing, so a job of theirs still running stops at its next model call", async () => {
  const { db } = ledger({}, [6]);
  const m = model();
  const money = createPersonMoney({ db, config: () => config, callModel: m.call, now: () => now });
  await assert.rejects(money.callModelFor("github:6")(request(0.5)), /This GitHub account is blocked on this screen/);
  assert.equal(m.asked.length, 0);
});

test("a call's cap is lowered to what is left, never raised, and what it cost is kept, also when it fails", async () => {
  const { db, rows } = ledger({ "github:7": 4.7 });
  const m = model(0.05);
  const money = createPersonMoney({ db, config: () => config, callModel: m.call, now: () => now });
  await money.callModelFor("github:7")(request(0.5));
  assert.ok(Math.abs(m.asked[0]!.maxUsd - 0.3) < 1e-9, "only the $0.30 left");
  await money.callModelFor("github:7")(request(0.1));
  assert.equal(m.asked[1]!.maxUsd, 0.1, "never more than the call's own cap, which the run's cap and the screen's month set");
  assert.deepEqual(rows.slice(-2), [{ owner: "github:7", usd: 0.05 }, { owner: "github:7", usd: 0.05 }]);
  assert.deepEqual(await money.monthOf("github:7"), { spentUsd: 4.8, capUsd: 5 });

  const failing = createPersonMoney({
    db,
    config: () => config,
    now: () => now,
    callModel: async () => {
      throw new ModelError("stopped at the budget", 0.02, true);
    },
  });
  await assert.rejects(failing.callModelFor("github:7")(request(0.1)), ModelError);
  assert.deepEqual(rows.at(-1), { owner: "github:7", usd: 0.02 }, "a call that failed part-way still counts");
});

test("calls at the same moment cannot spend the same money twice", async () => {
  const { db } = ledger({ "github:8": 4 });
  const m = model(0.01, 30);
  const money = createPersonMoney({ db, config: () => config, callModel: m.call, now: () => now });
  const call = money.callModelFor("github:8");
  const results = await Promise.allSettled([call(request(0.5)), call(request(0.5)), call(request(0.5))]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled", "rejected"], "the first two reserve the $1.00 left; the third has nothing");
  assert.ok(m.asked.reduce((sum, r) => sum + r.maxUsd, 0) <= 1 + 1e-9);
  // Once they have finished, what they did not spend is free again.
  await call(request(0.5));
  assert.equal(m.asked.length, 3);
});

test("each person's part of the month, the most first, and the words for when it starts again", async () => {
  const { db } = ledger({ "github:9": 1.25, "github:10": 3.5 });
  assert.deepEqual(await spendByPerson(db), [
    { owner: "github:10", login: "login-10", usd: 3.5 },
    { owner: "github:9", login: "login-9", usd: 1.25 },
  ]);
  assert.equal(startsAgain(new Date("2026-12-31T23:59:00Z")), "1 January");
  assert.equal(personLeftUsd(config.budget, { person: 1, people: 9.5 }, now), 0.5, "the smaller of their own left and the people's share left");
});
