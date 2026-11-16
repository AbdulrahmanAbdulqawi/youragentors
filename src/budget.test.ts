import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetError, planRun, worstCaseUsd } from "./budget.ts";
import { costOf, maxTokens, priceFor, utf8Bytes } from "./pricing.ts";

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
