import assert from "node:assert/strict";
import { test } from "node:test";
import { answerBound, answerToolCall, BUDGET_REACHED, checkModelsUsed, LAST_TOOL_CALL, ModelError, TOOL_LIMIT_REACHED, toldToFinish } from "./agent.ts";
import { planRun, type TurnInput, TurnLedger } from "./budget.ts";
import { priceFor, utf8Bytes } from "./pricing.ts";

const opus = priceFor("claude-opus-5-5").price;

/** A ledger one finished turn into a call; `maxUsd` decides how much room is left. */
function ledgerAfterOneTurn(maxUsd: number): TurnLedger {
  const ledger = new TurnLedger({ maxUsd, price: opus, outputLimit: 8000, promptBytes: 10_000 });
  ledger.startTurn({ input: 0, cacheWrite: 8000, cacheRead: 0 });
  ledger.finishTurn(300);
  return ledger;
}

/** The cap at which the turn reading `results` answers, `bytes` in all, just fits, after one turn. */
function capFitting(bytes: number, results = 1): number {
  const probe = ledgerAfterOneTurn(100);
  return probe.spentBoundUsd() + probe.nextTurnWorstUsd(bytes, results);
}
/** The cap at which a 9 kB answer just runs: its turn fits, with room for one refusal beside it. */
const answerCap = () => capFitting(9000 + utf8Bytes(BUDGET_REACHED), 2);

const tool = (text: string) => {
  const runs: number[] = [];
  return { runs, run: async () => (runs.push(1), text) };
};

type Played = { received: number; output: number } | undefined;

/**
 * Plays a whole call the way callClaude does, through answerToolCall: the
 * model always wants one more 9 kB read, until it is told to finish (it then
 * gives its final reply) or the call is stopped. `turn` says what each turn
 * really sends and writes, given the last turn and the bound on the next one.
 */
async function playCall(maxUsd: number, turn: (last: Played, bound: number) => TurnInput & { output: number }) {
  const ledger = new TurnLedger({ maxUsd, price: opus, outputLimit: 8000, promptBytes: 40_000 });
  let last: Played;
  const play = () => {
    const t = turn(last, ledger.nextInputTokens());
    assert.equal(ledger.startTurn(t), true, "every turn stays within what DevCrew's content explains");
    ledger.finishTurn(t.output);
    assert.ok(ledger.spentUsd() <= maxUsd, `turn ${ledger.turns}: $${ledger.spentUsd()} is within the $${maxUsd} cap`);
    last = { received: t.input + t.cacheWrite + t.cacheRead, output: t.output };
  };
  let answers = 0;
  for (let number = 1; ; number++) {
    play();
    const answer = await answerToolCall(ledger, { name: "read_file", number, maxCalls: 1000, resultBytes: 9000 }, async () => "x".repeat(9000));
    if ("stop" in answer) return { answers, ended: "stopped", spentUsd: ledger.spentUsd() };
    if (answer.text === BUDGET_REACHED) {
      play(); // reads the refusal and gives its final reply
      return { answers, ended: "finished", spentUsd: ledger.spentUsd() };
    }
    answers++;
  }
}

test("a call never spends past its cap, even when every turn costs its worst", async () => {
  for (const maxUsd of [0.5, 1.5, 3]) {
    // Nothing read from the cache, every token at the cache-write price, every turn writing its full output limit.
    const worst = (_last: Played, bound: number) => ({ input: 0, cacheWrite: bound, cacheRead: 0, output: 8000 });
    const { answers, spentUsd } = await playCall(maxUsd, worst);
    // The cap is the promise. When every turn really costs its worst there may
    // be no room left even for the turn reading a refusal, and the call stops
    // instead of finishing (v4 item B5 keeps what was done). Real turns read
    // the cache and finish: see the next test.
    assert.ok(spentUsd <= maxUsd, `$${spentUsd} <= $${maxUsd}`);
    if (maxUsd >= 1.5) assert.ok(answers >= 1, "and gets tool answers when the money allows");
  }
});

test("a call gets the steps its money really allows, several times the worst case up front", async () => {
  // A run that uses the cache, as real runs do: each turn reads what the last
  // one sent and writes only what is new; it writes 400 tokens; a 9 kB answer
  // is about 2,600 real tokens.
  const cached = (last: Played) => {
    const received = last ? last.received + last.output + 2600 + 55 : 13_000;
    return { input: 0, cacheWrite: received - (last?.received ?? 0), cacheRead: last?.received ?? 0, output: 400 };
  };
  const { answers, ended, spentUsd } = await playCall(1.5, cached);
  // Before D12: tool calls were cut until every turn at its worst fitted up front.
  const upFront = planRun({ price: opus, promptBytes: 40_000, searchBytes: 9000, maxOutputTokens: 8000, allowanceUsd: 1.5, maxSearches: 60 }).searches;
  assert.ok(answers >= 3 * upFront, `${answers} tool answers checked turn by turn; ${upFront} with the worst case up front`);
  assert.equal(ended, "finished");
  assert.ok(spentUsd <= 1.5);
});

test("a tool call is answered while the turn that reads its answer fits the cap", async () => {
  const ledger = ledgerAfterOneTurn(answerCap());
  const { runs, run } = tool("1: const a = 1;");
  const answer = await answerToolCall(ledger, { name: "read_file", number: 1, maxCalls: 60, resultBytes: 9000 }, run);
  assert.deepEqual(answer, { text: "1: const a = 1;" });
  assert.equal(runs.length, 1);
  // The room held for 9 kB is given back: only the real answer counts from now on.
  const fresh = ledgerAfterOneTurn(100);
  fresh.reserve(utf8Bytes("1: const a = 1;"));
  assert.equal(ledger.nextInputTokens(), fresh.nextInputTokens());
});

test("when the answer's turn would not fit, the model is told to finish and the tool does not run", async () => {
  const ledger = ledgerAfterOneTurn(answerCap() - 0.0001);
  const { runs, run } = tool("x");
  const answer = await answerToolCall(ledger, { name: "read_file", number: 1, maxCalls: 60, resultBytes: 9000 }, run);
  assert.deepEqual(answer, { text: BUDGET_REACHED });
  assert.equal(runs.length, 0);
});

test("when not even the turn reading a refusal fits, the call stops", async () => {
  const ledger = ledgerAfterOneTurn(capFitting(utf8Bytes(BUDGET_REACHED)) - 0.0001);
  const { runs, run } = tool("x");
  const answer = await answerToolCall(ledger, { name: "read_file", number: 1, maxCalls: 60, resultBytes: 9000 }, run);
  assert.ok("stop" in answer);
  if ("stop" in answer) assert.match(answer.stop, /no room for another turn.*still calling tools/);
  assert.equal(runs.length, 0);
});

test("the ceiling still holds: the last call is marked, the ones after it are refused", async () => {
  const ledger = ledgerAfterOneTurn(10);
  const last = await answerToolCall(ledger, { name: "grep", number: 60, maxCalls: 60, resultBytes: 9000 }, tool("found").run);
  assert.deepEqual(last, { text: `found${LAST_TOOL_CALL}` });
  const { runs, run } = tool("x");
  assert.deepEqual(await answerToolCall(ledger, { name: "grep", number: 61, maxCalls: 60, resultBytes: 9000 }, run), { text: TOOL_LIMIT_REACHED });
  assert.equal(runs.length, 0);
});

test("calls answered side by side cannot both take the last room", async () => {
  // Room for one 9 kB answer and a refusal beside it, not two answers.
  const ledger = ledgerAfterOneTurn(answerCap() + 0.0001);
  const first = tool("a");
  const second = tool("b");
  const answers = await Promise.all([
    answerToolCall(ledger, { name: "read_file", number: 1, maxCalls: 60, resultBytes: 9000 }, first.run),
    answerToolCall(ledger, { name: "read_file", number: 2, maxCalls: 60, resultBytes: 9000 }, second.run),
  ]);
  assert.deepEqual(answers, [{ text: "a" }, { text: BUDGET_REACHED }]);
  assert.equal(second.runs.length, 0);
});

test("a stop says whether the money ran out, and a finished call says whether it was told to finish early (v4 item B5)", async () => {
  const noRoom = await answerToolCall(ledgerAfterOneTurn(0.01), { name: "read_file", number: 1, maxCalls: 60, resultBytes: 9000 }, tool("x").run);
  assert.equal("stop" in noRoom && noRoom.budget, true, "out of money");
  const tooBig = await answerToolCall(ledgerAfterOneTurn(10), { name: "grep", number: 1, maxCalls: 60, resultBytes: 10 }, tool("x".repeat(11)).run);
  assert.equal("stop" in tooBig && tooBig.budget, false, "a bug, not money");
  assert.equal(new ModelError("x", 0.5, true).budget, true);
  assert.equal(new ModelError("x", 0.5).budget, false);

  assert.equal(toldToFinish(BUDGET_REACHED), "budget");
  assert.equal(toldToFinish(TOOL_LIMIT_REACHED), "tool limit");
  assert.equal(toldToFinish(`1: x${LAST_TOOL_CALL}`), "tool limit");
  assert.equal(toldToFinish("1: x"), undefined);
});

test("a tool with short answers declares a smaller bound, so its check holds less room", () => {
  assert.equal(answerBound({ maxResultBytes: 1500 }, 9000), 1500);
  assert.equal(answerBound({}, 9000), 9000);
  assert.equal(answerBound({ maxResultBytes: 20_000 }, 9000), 9000, "never more than the request allows for");
});

test("a tool answer larger than its declared bound stops the call", async () => {
  const ledger = ledgerAfterOneTurn(10);
  const answer = await answerToolCall(ledger, { name: "grep", number: 1, maxCalls: 60, resultBytes: 100 }, tool("x".repeat(101)).run);
  assert.ok("stop" in answer);
  if ("stop" in answer) assert.match(answer.stop, /grep tool answered with 101 bytes, more than the 100/);
});

test("a call must have run on the model it asked for", () => {
  assert.doesNotThrow(() => checkModelsUsed("claude-haiku-5-5", ["claude-haiku-5-5"]));

  const wrong = () => checkModelsUsed("claude-haiku-5-5", ["claude-opus-5-5"], 0.12);
  assert.throws(wrong, ModelError);
  assert.throws(wrong, /asked for claude-haiku-5-5, but the SDK reports the call ran on claude-opus-5-5\. Its answer was not used\./);
  try {
    wrong();
  } catch (error) {
    assert.equal((error as ModelError).costUsd, 0.12, "what it cost is still logged");
  }
  assert.throws(() => checkModelsUsed("claude-sonnet-5-5", []), /ran on no model/);
});

test("the SDK's own helper work on a cheaper model is allowed; a dearer or unknown extra model is not", () => {
  // Seen on real Sonnet calls: the SDK does small helper work of its own on Haiku.
  assert.doesNotThrow(() => checkModelsUsed("claude-sonnet-5-5", ["claude-haiku-5-5", "claude-sonnet-5-5"]));
  assert.doesNotThrow(() => checkModelsUsed("claude-opus-5-5", ["claude-haiku-5-5", "claude-opus-5-5"]));

  assert.throws(
    () => checkModelsUsed("claude-sonnet-5-5", ["claude-opus-5-5", "claude-sonnet-5-5"]),
    /asked for claude-sonnet-5-5, but the SDK also used claude-opus-5-5, which costs more or has no known price/,
    "the budget priced Sonnet, so Opus work could break it",
  );
  assert.throws(() => checkModelsUsed("claude-haiku-5-5", ["claude-haiku-5-5", "claude-next"]), /also used claude-next/);
  assert.throws(
    () => checkModelsUsed("claude-sonnet-5-5", ["claude-haiku-5-5"]),
    /asked for claude-sonnet-5-5, but the SDK reports the call ran on claude-haiku-5-5/,
    "the helper alone is not the requested model",
  );
});
