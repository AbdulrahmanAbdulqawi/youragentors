import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BudgetError, monthSpendFrom, OWN_TESTS, planByTurn, planRun, SDK_OVERHEAD_TOKENS, spendThisMonth, TOOL_FRAMING_TOKENS, TurnLedger, worstCaseUsd } from "./budget.ts";
import { connect, type Db, logRun, migrate } from "./db.ts";
import { costOf, maxTokens, priceFor, utf8Bytes } from "./pricing.ts";
import { recordStepTimes } from "./progress.ts";

const opus = priceFor("claude-opus-5-5").price;
// About what a real question sends: a 13.7 kB prompt, 9 kB per search result.
const shape = { price: opus, promptBytes: 13_700, searchBytes: 9_000, maxOutputTokens: 3_000 };

test("the worst case grows with every search", () => {
  const costs = [0, 1, 2, 3].map((searches) => worstCaseUsd(shape, searches));
  for (let i = 1; i < costs.length; i++) assert.ok(costs[i]! > costs[i - 1]!);
  // No searches: the prompt written to the cache once, plus a full output.
  assert.ok(Math.abs(costs[0]! - (6850 * 8 + 3000 * 20) / 1e6) < 1e-9);
});

test("a real run stays under its worst case", () => {
  // The measured ReelHub question with three searches cost $0.146.
  assert.ok(worstCaseUsd(shape, 3) > 0.146);
});

test("a run gets as many searches as its allowance can guarantee", () => {
  const plan = (allowanceUsd: number) => planRun({ ...shape, allowanceUsd, maxSearches: 3 });
  assert.equal(plan(5).searches, 3);
  assert.equal(plan(0.5).searches, 2);
  assert.equal(plan(0.3).searches, 1);
  assert.equal(plan(0.12).searches, 0);
  for (const allowance of [5, 0.5, 0.3, 0.12]) {
    assert.ok(plan(allowance).worstCaseUsd <= allowance);
  }
});

test("a run that cannot fit even without searches is refused before any call", () => {
  assert.throws(
    () => planRun({ ...shape, allowanceUsd: 0.05, maxSearches: 3 }),
    (e: unknown) => {
      assert.ok(e instanceof BudgetError);
      assert.match(e.message, /No model call was made/);
      return true;
    },
  );
});

test("never plans more searches than configured", () => {
  assert.equal(planRun({ ...shape, allowanceUsd: 100, maxSearches: 0 }).searches, 0);
  assert.equal(planRun({ ...shape, allowanceUsd: 100, maxSearches: 1 }).searches, 1);
});

test("an unknown model is priced as the dearest known one", () => {
  const unknown = priceFor("claude-something-new");
  assert.equal(unknown.known, false);
  assert.deepEqual(unknown.price, priceFor("claude-fable-5-2").price);
  assert.equal(priceFor("claude-haiku-5-5").known, true);
});

test("token estimates err on the high side, including for Arabic", () => {
  assert.equal(maxTokens(utf8Bytes("abcd")), 2);
  // Arabic letters are two bytes each in UTF-8.
  assert.equal(utf8Bytes("خدمات"), 10);
  assert.equal(maxTokens(utf8Bytes("خدمات")), 5);
  assert.equal(costOf({ input: 1e6, cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 }, opus), 4 + 8 + 0.2 + 20);
});

// --- Budget per turn (decision D12, v4 item B1) ---

const ledgerFor = (maxUsd: number, promptBytes = 10_000) =>
  new TurnLedger({ maxUsd, price: opus, outputLimit: 8000, promptBytes });

test("a turn that sends more than DevCrew's content explains is caught", () => {
  const first = ledgerFor(10);
  // The prompt (10 kB, at most 5,000 tokens) and room for the SDK.
  assert.equal(first.nextInputTokens(), 5000 + SDK_OVERHEAD_TOKENS);
  assert.equal(first.startTurn({ input: 2, cacheWrite: 7998, cacheRead: 0 }), true);
  first.finishTurn(500);
  first.reserve(2000); // one tool answer of 2 kB
  // What the last turn really sent, its output, the answer, its framing, room for the SDK.
  assert.equal(first.nextInputTokens(), 8000 + 500 + 1000 + TOOL_FRAMING_TOKENS + SDK_OVERHEAD_TOKENS);
  assert.equal(first.startTurn({ input: 0, cacheWrite: 4700, cacheRead: 8000 }), true);

  const second = ledgerFor(10);
  second.startTurn({ input: 0, cacheWrite: 8000, cacheRead: 0 });
  second.finishTurn(500);
  second.reserve(2000);
  assert.equal(second.startTurn({ input: 0, cacheWrite: 4701, cacheRead: 8000 }), false, "one token more than explained");
});

test("a running turn counts with its full output limit; its real output frees the room", () => {
  const ledger = ledgerFor(0.5);
  ledger.startTurn({ input: 0, cacheWrite: 8000, cacheRead: 0 });
  assert.ok(Math.abs(ledger.spentUsd() - 8000 * 8e-6) < 1e-12, "known: the input only");
  assert.ok(Math.abs(ledger.spentBoundUsd() - (8000 * 8e-6 + 8000 * 20e-6)) < 1e-12, "at most: with the full output");
  assert.equal(ledger.fits(9000), false, "while the turn runs, reading a 9 kB answer may not fit $0.50");
  ledger.finishTurn(300);
  assert.equal(ledger.spentUsd(), ledger.spentBoundUsd());
  assert.equal(ledger.fits(9000), true, "with its real output known, it does");
});

test("an agent planned turn by turn gets its whole ceiling, no tools, or a refusal before any call", () => {
  // About the planner on ReelHub (2026-11-19): a 12 kB prompt, 6,000 output tokens, Opus, the $0.50 per-run cap.
  const shape = { price: opus, promptBytes: 12_000, outputLimit: 6000, answerBytes: 9000, ceiling: 40 };
  const refusal = (first: number) => `too big: the first turn can cost $${first.toFixed(2)}`;
  const roomy = planByTurn({ ...shape, allowanceUsd: 0.5 }, refusal);
  assert.equal(roomy.toolCalls, 40);
  assert.ok(Math.abs(roomy.firstTurnUsd - ((6000 + SDK_OVERHEAD_TOKENS) * 8 + 6000 * 20) / 1e6) < 1e-12);
  assert.equal(planByTurn({ ...shape, allowanceUsd: roomy.firstTurnUsd + 0.001 }, refusal).toolCalls, 0, "only an answer from the prompt fits");
  assert.throws(() => planByTurn({ ...shape, allowanceUsd: 0.1 }, refusal), (e: unknown) => e instanceof BudgetError && /too big: the first turn can cost \$0\.19/.test(e.message));
});

test("room held for an answer counts until it is settled at its real size", () => {
  const ledger = ledgerFor(10);
  ledger.startTurn({ input: 0, cacheWrite: 8000, cacheRead: 0 });
  ledger.finishTurn(100);
  const before = ledger.nextInputTokens();
  ledger.reserve(9000);
  assert.equal(ledger.nextInputTokens(), before + 4500 + TOOL_FRAMING_TOKENS);
  ledger.settle(9000, 40);
  assert.equal(ledger.nextInputTokens(), before + 20 + TOOL_FRAMING_TOKENS);
});

test("the month's spending is counted per kind of run, DevCrew's own test runs apart, and per day for a week", () => {
  // 3 December: the week reaches back into November, which the month's totals leave out.
  const now = new Date("2026-12-03T10:00:00Z");
  const spend = monthSpendFrom([
    { kind: "review", day: "2026-12-01", yours: true, usd: 2, runs: 2 },
    { kind: "review", day: "2026-12-03", yours: false, usd: 0.5, runs: 3 },
    { kind: "implement", day: "2026-12-02", yours: true, usd: 3, runs: 1 },
    { kind: "ask", day: "2026-12-03", yours: true, usd: 0.25, runs: 4 },
    { kind: "implement-plan", day: "2026-12-03", yours: true, usd: 0.5, runs: 1 },
    { kind: "implement-spec", day: "2026-12-03", yours: true, usd: 0.25, runs: 1 },
    { kind: "index", day: "2026-12-01", yours: true, usd: 0, runs: 9 },
    { kind: "review", day: "2026-11-29", yours: true, usd: 7, runs: 1 },
  ], now);
  assert.equal(spend.month, "2026-12");
  assert.equal(spend.totalUsd, 6.5, "November is not this month");
  assert.deepEqual(spend.byKind, [
    { kind: "changes", usd: 3, runs: 1 },
    { kind: "reviews", usd: 2, runs: 2 },
    { kind: "plans and specs", usd: 0.75, runs: 2 },
    { kind: OWN_TESTS, usd: 0.5, runs: 3 },
    { kind: "questions", usd: 0.25, runs: 4 },
  ], "free runs (project reads) are left out; runs of no project are DevCrew's own tests");
  assert.deepEqual(spend.perDay.map((d) => d.day), ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.deepEqual(spend.perDay.map((d) => d.usd), [0, 0, 7, 0, 2, 3, 1.5]);
});

// Runs and step times by the project's id (step 2 of names unique per owner), against a real Postgres: a fresh
// database is made for the test and dropped afterwards.
const SERVER = "postgres://postgres:postgres@localhost:5432/postgres";

/** Makes an empty, migrated database on the real Postgres, runs `body` on it, and drops it again. */
const withDatabase = async (body: (db: Db) => Promise<void>) => {
  const admin = connect(SERVER);
  const name = `devcrew_budget_test_${randomBytes(6).toString("hex")}`;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const db = connect(SERVER.replace(/\/postgres$/, `/${name}`));
    try {
      await migrate(db);
      await body(db);
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
};
const addProject = async (db: Db, name: string): Promise<string> =>
  (await db.query("INSERT INTO repos (name, root, embedding_model, file_count, chunk_count) VALUES ($1, $2, 'm', 0, 0) RETURNING id", [name, `/repos/${name}`])).rows[0].id;

test("new runs and step times carry their project's id, and the month's spending is counted by it", async () => {
  await withDatabase(async (db) => {
    const shop = await addProject(db, "shop");
    await addProject(db, "api");
    await logRun(db, { kind: "review", repo: "shop", durationMs: 1, costUsd: 0.5, ok: true });
    await logRun(db, { kind: "ask", repo: "api", durationMs: 1, costUsd: 0.25, ok: true });
    await logRun(db, { kind: "review", repo: undefined, durationMs: 1, costUsd: 0.1, ok: true });
    await recordStepTimes(db, "review", "shop", [{ step: "read", label: "Read", startedAt: "2026-12-03T10:00:00Z", endedAt: "2026-12-03T10:00:02Z" }]);

    const runs = (await db.query("SELECT repo, repo_id FROM runs ORDER BY id")).rows.map((r) => [r.repo, r.repo_id]);
    assert.deepEqual(runs[0], ["shop", shop]);
    assert.deepEqual(runs[2], [null, null], "a run of no project has no id");
    assert.deepEqual((await db.query("SELECT repo, repo_id FROM step_times")).rows.map((r) => [r.repo, r.repo_id]), [["shop", shop]]);

    const onlyShop = await spendThisMonth(db, "shop");
    assert.deepEqual(onlyShop.byKind, [{ kind: "reviews", usd: 0.5, runs: 1 }]);
    const every = await spendThisMonth(db, undefined);
    assert.ok(Math.abs(every.totalUsd - 0.85) < 1e-9);
    assert.deepEqual(every.byKind.find((k) => k.kind === OWN_TESTS), { kind: OWN_TESTS, usd: 0.1, runs: 1 });
  });
});
