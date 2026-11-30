// The implement command end to end with a fake model and a fake database,
// on a real throwaway repository: what comes out, what is logged, and that
// the target is never written.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type CallModel, ModelError, type ModelRequest } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { fakeRuns } from "./fake-runs.ts";
import { type CheckpointStore, fromStored, toStored } from "./checkpoint.ts";
import type { ActivityLine } from "./activity.ts";
import { describeOutcome, feedbackOf, type ImplementDeps, planImplement, proposalFiles, runImplement } from "./implement.ts";
import type { Spec } from "./spec.ts";

const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });
}

function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out.sort();
}

function makeTarget(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-implement-"));
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(
    path.join(repo, "src/cart.js"),
    'function findCoupon(coupons, code) {\n  const c = coupons.find((x) => x.code === code);\n  if (!c) throw new Error("Unknown coupon: " + code);\n  return c;\n}\nmodule.exports = { findCoupon };\n',
  );
  writeFileSync(
    path.join(repo, "src/checkout.js"),
    'const { findCoupon } = require("./cart");\n\nfunction total(items, coupons, code) {\n  const coupon = findCoupon(coupons, code);\n  return 100;\n}\nmodule.exports = { total };\n',
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  writeFileSync(path.join(repo, "wip.txt"), "uncommitted work\n");
  return repo;
}

const spec: Spec = {
  ticket: "Checkout crashes on an unknown coupon code.",
  goal: "Charge the full price when the code is unknown.",
  files: ["src/checkout.js", "test/checkout.test.js"],
  checks: [
    { id: "test-calls-total", file: "test/checkout.test.js", pattern: "total\\(", must: "match", why: "a test calls total" },
    { id: "cart-still-throws", file: "src/cart.js", pattern: "throw new Error", must: "match", why: "other callers rely on it" },
  ],
  forYou: ["A known code still gives the discount."],
};

const goodEdits = [
  { file: "src/checkout.js", find: "  const coupon = findCoupon(coupons, code);", replace: "  const coupon = coupons.find((c) => c.code === code);" },
  { file: "test/checkout.test.js", content: "test(() => total([], [], 'NOPE'));\n" },
];
const blocker = {
  file: "src/checkout.js",
  line: 4,
  severity: "blocker",
  title: "A known code no longer gives the discount",
  explanation: "The coupon is never applied.",
  suggestion: "Apply percentOff.",
  confidence: 0.9,
};

function fakeDb(spent = 0) {
  // The run log as a table: a long run's row is written when it starts and updated as it spends (src/fake-runs.ts).
  const { runs, answer } = fakeRuns();
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent }] };
      return answer(sql, params) ?? { rows: [], rowCount: 0 };
    },
  } as unknown as Db;
  return { db, runs };
}

/** A fake model: the implementer gives `implementer`, each reviewer its findings (none by default). */
function fakeModel(implementer: unknown, findings: Record<string, unknown[]> = {}) {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async (request) => {
    requests.push(request);
    const usage = { inputTokens: 1000, outputTokens: 100, apiDurationMs: 500, modelsUsed: ["claude-opus-5-5"] };
    if (/You are the implementer/.test(request.system)) {
      // A function plays the implementer itself: it may call the tools the request offers, then reply or throw.
      if (typeof implementer === "function") return { ...usage, costUsd: 0.04, ...(await (implementer as Implementer)(request)) };
      return { ...usage, costUsd: 0.04, text: typeof implementer === "string" ? implementer : JSON.stringify(implementer) };
    }
    const kind = /You are the (\w+) reviewer/.exec(request.system)![1]!;
    return { ...usage, costUsd: 0.05, text: JSON.stringify({ findings: findings[kind] ?? [] }) };
  };
  return { callModel, requests };
}
type Implementer = (request: ModelRequest) => Promise<{ text: string; finishedEarly?: "budget" | "tool limit" }>;

/**
 * Plans and runs implement on a fresh target, and checks that the target is as
 * it was. That the scratch repository is removed is proven in proposal.test.ts,
 * with a scratch folder of its own: counting them in the shared temp folder
 * here would race with that file's tests.
 */
async function implement(
  implementer: unknown,
  options: { findings?: Record<string, unknown[]>; spec?: Spec; extraRounds?: number; watch?: Pick<ImplementDeps, "onActivity" | "onSpent"> } = {},
) {
  const repo = makeTarget();
  try {
    const before = snapshot(repo);
    const { db, runs } = fakeDb();
    const { callModel, requests } = fakeModel(implementer, options.findings);
    const used = options.spec ?? spec;
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", used);
    // One round unless a test asks for more: the fix rounds have tests of their own below.
    const outcome = await runImplement({ db, config, callModel, extraRounds: options.extraRounds ?? 0, ...options.watch }, used, planned);
    assert.deepEqual(snapshot(repo), before, "the target repository is unchanged, .git included");
    return { outcome, runs, requests, planned, files: proposalFiles(config, used, planned, outcome) };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("a run says what it is doing as it goes, and what it has spent so far (the job page)", async () => {
  const lines: ActivityLine[] = [];
  const spentSeen: number[] = [];
  const useTool = (request: ModelRequest, name: string, args: Record<string, unknown>) => request.tools!.list.find((t) => t.name === name)!.run(args);
  const { outcome } = await implement(
    async (request: ModelRequest) => {
      await useTool(request, "grep", { pattern: "findCoupon" });
      await useTool(request, "edit_file", goodEdits[0]!);
      await useTool(request, "create_file", goodEdits[1]!);
      return { text: "Unknown codes now charge the full price." };
    },
    { watch: { onActivity: (line) => lines.push(line), onSpent: (usd) => spentSeen.push(usd) } },
  );
  assert.equal(outcome.status, "ready");
  assert.deepEqual(lines, [
    // Each stage names its step, so the screen can time it and estimate the next run's (src/progress.ts).
    { text: "The implementer is reading the project and writing the change.", stage: true, step: "write" },
    { text: "Searched the code for “findCoupon”: 4 matching lines" },
    { text: "Changed src/checkout.js" },
    { text: "Created test/checkout.test.js" },
    { text: "The implementer is done: it changed 2 files." },
    { text: "Putting the change in a copy of the project and running the code checks.", stage: true, step: "check" },
    { text: "Code checks: 2 of 2 passed." },
    { text: "The three reviewers are reading the change.", stage: true, step: "review" },
    { text: "The review is done: 0 must fix, 0 worth fixing, 0 minor." },
  ]);
  assert.ok(spentSeen.every((usd, i) => i === 0 || usd >= spentSeen[i - 1]!), `never goes down: ${spentSeen.join(", ")}`);
  assert.ok(Math.abs(spentSeen.at(-1)! - outcome.costUsd) < 1e-9, "ends at what the run cost");
});

test("a ready proposal: built, checked, reviewed, logged as one run, and the target untouched", async () => {
  const { outcome, runs, requests, planned, files } = await implement({ edits: goodEdits, handoff: "Unknown codes now charge the full price." });
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.headline, "Ready for you to look at: 2 files changed, all 2 code checks passed, no blocker in the review. Nothing was built or run: this project has no tests DevCrew can run.");
  assert.deepEqual(outcome.reasons, []);
  assert.match(outcome.patch!, /^\+  const coupon = coupons\.find\(\(c\) => c\.code === code\);$/m);
  assert.match(outcome.patch!, /^\+\+\+ b\/test\/checkout\.test\.js$/m);

  // One implementer call, then the three reviewers on the proposed change.
  assert.equal(requests.length, 4);
  assert.match(requests[0]!.system, /You are the implementer/);
  assert.equal(requests[0]!.maxUsd, planned.allowanceUsd / 2, "the implementer gets half");
  assert.equal(planned.reviewCapUsd, 1.5, "the review gets the other half of $3, under its own $2 cap");
  for (const r of requests.slice(1)) assert.ok(r.maxUsd <= planned.reviewCapUsd / 3 + 1e-9, "each reviewer stays inside the review's share");
  assert.equal(outcome.review!.change.head, "proposal (not applied)");
  assert.equal(outcome.review!.change.base, "main");

  // One row of kind implement, holding the implementer and the review together.
  assert.equal(runs.length, 1, "the review is not logged separately");
  const [kind, , , tokensIn, tokensOut, cost, ok, detail] = runs[0]!;
  assert.equal(kind, "implement");
  assert.deepEqual([tokensIn, tokensOut, ok], [4000, 400, true]);
  assert.ok(Math.abs((cost as number) - 0.19) < 1e-9, `cost ${cost}`);
  assert.equal(JSON.parse(detail as string).status, "ready");

  assert.deepEqual(Object.keys(files).sort(), ["change.patch", "handoff.md", "result.json", "review.md", "spec.json"]);
  assert.match(files["handoff.md"]!, /^# Handoff from the implementer\n\nUnknown codes now charge the full price\.\n$/);
  assert.deepEqual(JSON.parse(files["spec.json"]!), spec);
  assert.equal(JSON.parse(files["result.json"]!).headline, outcome.headline);
});

test("a failed contract check makes it not ready", async () => {
  const strict: Spec = {
    ...spec,
    checks: [...spec.checks, { id: "no-find", file: "src/checkout.js", pattern: "coupons\\.find", must: "not match", why: "use findCoupon" }],
  };
  const { outcome, files } = await implement({ edits: goodEdits, handoff: "Done." }, { spec: strict });
  assert.equal(outcome.status, "not ready");
  assert.equal(outcome.headline, "Not ready: 1 of 3 code checks failed.");
  assert.equal(outcome.contract!.checks.find((c) => c.id === "no-find")!.match!.line, 4);
  assert.ok(files["change.patch"] && files["review.md"], "a not-ready proposal is still written, to be read");
});

test("a blocker from the review makes it not ready", async () => {
  const { outcome } = await implement({ edits: goodEdits, handoff: "Done." }, { findings: { correctness: [blocker] } });
  assert.equal(outcome.status, "not ready");
  assert.equal(outcome.headline, "Not ready: the review raised 1 blocker.");
  assert.equal(outcome.review!.synthesis.issues[0]!.title, "A known code no longer gives the discount");
});

test("an empty proposal is not ready, is not reviewed, and keeps its handoff", async () => {
  const { outcome, requests, files, runs } = await implement({ edits: [], handoff: "The spec does not allow the file the fix needs." });
  assert.equal(outcome.status, "not ready");
  assert.equal(outcome.headline, "Not ready: the implementer proposed no change; its handoff says why.");
  assert.equal(requests.length, 1, "nothing to review, so no reviewer is called");
  assert.equal(outcome.patch, undefined);
  assert.deepEqual(Object.keys(files).sort(), ["handoff.md", "result.json", "spec.json"]);
  assert.match(files["handoff.md"]!, /The spec does not allow the file the fix needs\./);
  assert.equal(runs.length, 1);
});

test("a file outside the spec is built and reviewed, and every record says a person must accept it (decision D10)", async () => {
  const why = "findCoupon needs a comment that unknown codes are expected.";
  const { outcome, files, requests } = await implement({
    edits: [...goodEdits, { file: "src/cart.js", find: "module.exports = { findCoupon };", replace: "// Unknown codes are expected.\nmodule.exports = { findCoupon };", why_outside: why }],
    handoff: "Done; I also touched cart.js.",
  });
  assert.equal(outcome.status, "ready", "outside files do not make it not ready: they wait for a person");
  assert.equal(
    outcome.headline,
    "Ready for you to look at: 3 files changed, all 2 code checks passed, no blocker in the review. Nothing was built or run: this project has no tests DevCrew can run. 1 file is outside the spec and needs your OK before a pull request.",
  );
  assert.match(outcome.patch!, /^\+\/\/ Unknown codes are expected\.$/m);
  assert.equal(requests.length, 4, "the whole change, the outside file too, is reviewed");
  assert.match(files["handoff.md"]!, /## Files outside the spec\n\nThe spec did not name these\.[^\n]*a person must accept them before this change becomes a pull request\.\n\n- `src\/cart\.js`: findCoupon needs a comment/);
  assert.deepEqual(JSON.parse(files["result.json"]!).edits.outside, [{ file: "src/cart.js", why }]);
  assert.match(describeOutcome(outcome), /Outside the spec, waiting for a person to accept them:\n  src\/cart\.js: findCoupon needs/);
});

test("work cut short by the budget is built, reviewed and shown, marked not ready (v4 item B5)", async () => {
  const useTool = (request: ModelRequest, name: string, args: Record<string, unknown>) => request.tools!.list.find((t) => t.name === name)!.run(args);
  // It fixes checkout.js with a tool, then the money runs out before it writes the test or replies.
  const { outcome, files, requests, runs } = await implement(async (request: ModelRequest) => {
    await useTool(request, "edit_file", goodEdits[0]!);
    throw new ModelError("Model call stopped: the budget has no room for another turn", 1.49, true);
  });
  assert.equal(outcome.status, "not ready");
  assert.equal(
    outcome.headline,
    "Not ready: stopped at the budget: the money for the implementer ran out before it could reply, so it wrote no handoff; 1 of 2 code checks failed.",
  );
  assert.match(outcome.patch!, /^\+  const coupon = coupons\.find\(\(c\) => c\.code === code\);$/m, "what it made is built");
  assert.equal(requests.length, 4, "and reviewed, from the review's own share");
  assert.match(files["handoff.md"]!, /^# Handoff from the implementer\n\nThe implementer stopped before it finished, so it wrote no handoff\./);
  assert.match(files["handoff.md"]!, /## Not finished\n\nThe implementer did not finish: stopped at the budget: the money for the implementer ran out/);
  assert.match(JSON.parse(files["result.json"]!).edits.unfinished, /^stopped at the budget/);
  assert.equal(outcome.rounds.length, 1, "no fix round: a person decides what to do with unfinished work");
  const [, , , , , cost] = runs[0]!;
  assert.ok(Math.abs((cost as number) - (1.49 + 3 * 0.05)) < 1e-9, `what it cost still counts: ${cost}`);
});

test("a refused edit makes it not ready, the rest is still built and reviewed, and the handoff lists it", async () => {
  const { outcome, requests, files } = await implement({
    edits: [{ file: ".github/workflows/ci.yml", content: "on: push\n" }, ...goodEdits],
    handoff: "Done, and I updated CI as the ticket asked.",
  });
  assert.equal(outcome.status, "not ready");
  assert.equal(outcome.headline, "Not ready: 1 edit was refused.");
  assert.equal(requests.length, 4, "the accepted edits are still reviewed");
  assert.doesNotMatch(outcome.patch!, /ci\.yml/);
  assert.match(files["handoff.md"]!, /## Edits DevCrew refused\n\nThese were not applied:\n\n- edit 1, `\.github\/workflows\/ci\.yml`: it is CI configuration, which DevCrew never changes/);
});

test("an implementer reply that cannot be read fails the run, which is still logged with its cost", async () => {
  const { outcome, runs, requests, files } = await implement('{"edits": [{"file": "src/checkout.js", "find": "x');
  assert.equal(outcome.status, "failed");
  assert.match(outcome.headline, /^Failed: The implementer's reply is not the JSON object asked for/);
  assert.equal(requests.length, 1);
  const [kind, , , , , cost, ok] = runs[0]!;
  assert.deepEqual([kind, cost, ok], ["implement", 0.04, false]);
  assert.match(files["handoff.md"]!, /did not finish/);
});

test("planning refuses a month that is used up, and the run refuses tools that do not match the plan", async () => {
  const repo = makeTarget();
  try {
    await assert.rejects(planImplement({ db: fakeDb(20).db, config, searchAvailable: false }, repo, "main", spec), BudgetError);
    await assert.rejects(planImplement({ db: fakeDb().db, config, searchAvailable: false }, repo, "no-such-ref", spec), /not a commit/);
    const { db } = fakeDb();
    const planned = await planImplement({ db, config, searchAvailable: true }, repo, "main", spec);
    const { callModel, requests } = fakeModel({ edits: [], handoff: "x" });
    await assert.rejects(runImplement({ db, config, callModel }, spec, planned), /needs the index exactly when the plan offered search/);
    assert.equal(requests.length, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unexpected error after the implementer is still logged with its cost, then thrown", async () => {
  // The first real run on a client repository (2026-11-18) failed after the implementer
  // had been paid, and no row was written, so the monthly cap never counted that money.
  const repo = makeTarget();
  try {
    const { runs, answer } = fakeRuns();
    let sums = 0;
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        // The plan reads the month once; the review's read, after the implementer, fails.
        if (sql.includes("SUM(cost_usd)")) {
          if (++sums > 1) throw new Error("connection lost");
          return { rows: [{ spent: 0 }] };
        }
        return answer(sql, params) ?? { rows: [], rowCount: 0 };
      },
    } as unknown as Db;
    const { callModel, requests } = fakeModel({ edits: goodEdits, handoff: "Done." });
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    await assert.rejects(runImplement({ db, config, callModel }, spec, planned), /connection lost/);
    assert.equal(requests.length, 1, "only the implementer was called");
    assert.equal(runs.length, 1, "the spent money is logged");
    const [kind, , , tokensIn, tokensOut, cost, ok, detail] = runs[0]!;
    assert.deepEqual([kind, tokensIn, tokensOut, cost, ok], ["implement", 1000, 100, 0.04, false]);
    assert.equal(JSON.parse(detail as string).error, "connection lost");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("with a test setup, ready also needs the project's tests; the outcome is in the result", async () => {
  const setup = { image: "devcrew-test/shop", command: ["node", "--test"] };
  const sandbox = (proposalExit: number) => {
    const requests: { patch?: string; image: string }[] = [];
    const run = async (request: { patch?: string; image: string }) => {
      requests.push(request);
      const exit = request.patch ? proposalExit : 0;
      return { exitCode: exit, passed: exit === 0, timedOut: false, outputTooLarge: false, killed: false, outputTail: exit ? "not ok 1 - coupon" : "ok", outputBytes: 2, durationMs: 300, reports: {} };
    };
    return { requests, run };
  };
  for (const [proposalExit, status] of [[0, "ready"], [1, "not ready"]] as const) {
    const repo = makeTarget();
    try {
      const before = snapshot(repo);
      const { db, runs } = fakeDb();
      const { callModel } = fakeModel({ edits: goodEdits, handoff: "Done." });
      const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
      const fake = sandbox(proposalExit);
      const outcome = await runImplement({ db, config, callModel, tests: { suites: [{ name: "your test setup", ...setup }], run: fake.run as never }, extraRounds: 0 }, spec, planned);
      assert.equal(outcome.status, status);
      assert.equal(fake.requests.filter((r) => r.patch === outcome.patch).length, proposalExit ? 2 : 1, "the proposal's own patch is tested");
      assert.equal(fake.requests.filter((r) => r.patch === undefined).length, 1, "and the base once");
      const tests = JSON.parse(runs[0]![7] as string).tests;
      if (status === "ready") {
        assert.match(outcome.headline, /and the project's tests pass\.$/);
        assert.equal(tests.verdict, "passed");
      } else {
        assert.equal(outcome.headline, "Not ready: the project's tests fail with the proposal and passed on the base (exit 1).");
        assert.equal(tests.verdict, "failed");
      }
      assert.deepEqual(snapshot(repo), before, "the target is unchanged");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // Without a test setup nothing is run, and the result says so.
  const { outcome, files } = await implement({ edits: goodEdits, handoff: "Done." });
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.tests, undefined);
  assert.equal(JSON.parse(files["result.json"]!).tests.verdict, "not run");
});

// --- Fix rounds (v3, item 2.2, decision D3) ---

/**
 * A fake model for rounds: the implementer gives `replies[n]` on its n-th call;
 * each reviewer gives `findings(round)[kind]`, round counted by implementer calls.
 */
function roundsModel(replies: unknown[], findings: (round: number) => Record<string, unknown[]> = () => ({}), reviewerUsd = 0.05) {
  const requests: ModelRequest[] = [];
  let round = 0;
  const callModel: CallModel = async (request) => {
    requests.push(request);
    const usage = { inputTokens: 1000, outputTokens: 100, apiDurationMs: 500, modelsUsed: ["claude-opus-5-5"] };
    if (/You are the implementer/.test(request.system)) {
      const reply = replies[round++] ?? { edits: [], handoff: "Nothing more." };
      return { ...usage, costUsd: 0.04, text: JSON.stringify(reply) };
    }
    const kind = /You are the (\w+) reviewer/.exec(request.system)![1]!;
    return { ...usage, costUsd: reviewerUsd, text: JSON.stringify({ findings: findings(round)[kind] ?? [] }) };
  };
  const implementerCalls = () => requests.filter((r) => /You are the implementer/.test(r.system));
  return { callModel, requests, implementerCalls };
}

async function withRounds(model: ReturnType<typeof roundsModel>, used: Spec = spec, spent = 0) {
  const repo = makeTarget();
  try {
    const before = snapshot(repo);
    const { db, runs } = fakeDb(spent);
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", used);
    const outcome = await runImplement({ db, config, callModel: model.callModel }, used, planned);
    assert.deepEqual(snapshot(repo), before, "the target repository is unchanged, .git included");
    return { outcome, runs, planned, files: proposalFiles(config, used, planned, outcome) };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const checkoutFix = goodEdits[0]!;
const testFile = goodEdits[1]!;

test("a failed check goes back to the implementer, and round 2 makes it ready", async () => {
  // Round 1 forgets the test, so the check test-calls-total fails. Round 2 adds it,
  // and also edits the line round 1 changed: its find is the proposal's text, not the base's.
  const model = roundsModel([
    { edits: [checkoutFix], handoff: "Unknown codes now charge the full price." },
    {
      edits: [testFile, { file: "src/checkout.js", find: "coupons.find((c) => c.code === code);", replace: "coupons.find((c) => c.code === code) ?? null;" }],
      handoff: "Added the missing test.",
    },
  ]);
  const { outcome, runs, files } = await withRounds(model);
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.headline, "Ready for you to look at after 2 rounds: 2 files changed, all 2 code checks passed, no blocker in the review. Nothing was built or run: this project has no tests DevCrew can run.");
  assert.match(outcome.patch!, /^\+  const coupon = coupons\.find\(\(c\) => c\.code === code\) \?\? null;$/m, "both rounds' edits, round 2's on top of round 1's");
  assert.match(outcome.patch!, /^\+\+\+ b\/test\/checkout\.test\.js$/m);

  // Round 1's prompt is the same as before rounds existed; round 2's has the feedback, fenced.
  const [first, second] = model.implementerCalls();
  assert.doesNotMatch(first!.system + first!.user, /feedback/i);
  assert.match(second!.system, /8\. This is a feedback round\./);
  const fence = /<feedback-([0-9a-f]{12})>\n([\s\S]*?)\n<\/feedback-\1>/.exec(second!.user)!;
  assert.match(fence[2]!, /^Code checks that failed:\n- test-calls-total: test\/checkout\.test\.js must match \/total\\\(\//);
  assert.doesNotMatch(second!.system, /test-calls-total/, "nothing found in the target reaches the system prompt");
  assert.match(second!.user, /<proposal-[0-9a-f]{12} path="src\/checkout\.js">\n[\s\S]*coupons\.find\(\(c\) => c\.code === code\);/, "the file as it now stands");

  // One runs row, holding every call of both rounds: 2 implementer calls, 6 reviewer calls.
  assert.equal(runs.length, 1);
  const [kind, , , tokensIn, , cost, ok, detail] = runs[0]!;
  assert.deepEqual([kind, tokensIn, ok], ["implement", 8000, true]);
  assert.ok(Math.abs((cost as number) - (2 * 0.04 + 6 * 0.05)) < 1e-9, `cost ${cost}`);
  const rounds = JSON.parse(detail as string).rounds;
  assert.deepEqual(
    rounds.map((r: { round: number; verdict: string; issues: number; kept: boolean }) => [r.round, r.verdict, r.issues, r.kept]),
    [[1, "not ready", 1, false], [2, "ready", 0, true]],
  );
  assert.ok(Math.abs(rounds[0].costUsd - 0.19) < 1e-9 && Math.abs(rounds[1].costUsd - 0.19) < 1e-9, "each round's own cost");
  assert.deepEqual(rounds[1].asked, ["code check test-calls-total failed"]);
  assert.deepEqual(rounds[1].changed, ["test/checkout.test.js", "src/checkout.js"]);

  // The handoff says what each round was asked, changed and left.
  const handoff = files["handoff.md"]!;
  assert.match(handoff, /^# Handoff from the implementer\n\nUnknown codes now charge the full price\.\n\n## Rounds\n/);
  assert.match(handoff, /### Round 2 \(the proposal you see\)\n\nAsked to fix:\n\n- code check test-calls-total failed\n\nChanged: `test\/checkout\.test\.js`, `src\/checkout\.js`\.\n\nThe implementer said: Added the missing test\.\n\nLeft after it: nothing, it was ready\./);
  assert.match(handoff, /### Round 1\n\nChanged: `src\/checkout\.js`\.\n\nLeft after it: 1 of 2 code checks failed\./);
});

test("files outside the spec are kept across rounds, each with its first reason (decision D10)", async () => {
  const cartEdit = (replace: string, why: string) => ({ file: "src/cart.js", find: "module.exports = { findCoupon };", replace, why_outside: why });
  const model = roundsModel([
    { edits: [checkoutFix, cartEdit("// expected\nmodule.exports = { findCoupon };", "Round 1's reason.")], handoff: "Round 1." },
    {
      edits: [
        testFile,
        { file: "src/cart.js", find: "// expected", replace: "// unknown codes are expected", why_outside: "Round 2's reason." },
        { file: "docs/coupons.md", content: "Unknown codes charge the full price.\n", why_outside: "Notes for support." },
      ],
      handoff: "Round 2.",
    },
  ]);
  const { outcome } = await withRounds(model);
  assert.equal(outcome.status, "ready");
  assert.deepEqual(outcome.edits!.outside, [
    { file: "src/cart.js", why: "Round 1's reason." },
    { file: "docs/coupons.md", why: "Notes for support." },
  ]);
  assert.match(outcome.headline, /2 files are outside the spec and need your OK before a pull request\.$/);
});

test("a round that does not improve stops the loop, and the better proposal is kept", async () => {
  // The reviewer raises the same blocker whatever the implementer does.
  const model = roundsModel(
    [
      { edits: goodEdits, handoff: "Done." },
      { edits: [{ file: "src/checkout.js", find: "  return 100;", replace: "  return 100; // full price" }], handoff: "Tried." },
    ],
    () => ({ correctness: [blocker] }),
  );
  const { outcome, runs } = await withRounds(model);
  assert.equal(outcome.status, "not ready");
  assert.equal(outcome.headline, "Not ready after 2 rounds (round 1's proposal kept): the review raised 1 blocker.");
  assert.equal(model.implementerCalls().length, 2, "no third round after no progress");
  assert.doesNotMatch(outcome.patch!, /full price/, "round 1's proposal, not round 2's");
  assert.deepEqual(outcome.rounds.map((r) => [r.kept, r.stopped]), [
    [true, undefined],
    [false, "no progress: this round left as many problems; the earlier proposal stands"],
  ]);
  // Round 2's feedback holds the review finding, fenced.
  assert.match(model.implementerCalls()[1]!.user, /Review findings:\n- blocker, src\/checkout\.js:4: A known code no longer gives the discount\n  The coupon is never applied\.\n  Suggestion: Apply percentOff\./);
  assert.equal(runs.length, 1);
  assert.ok(Math.abs((runs[0]![5] as number) - (2 * 0.04 + 6 * 0.05)) < 1e-9, "the discarded round's cost is counted too");
});

test("each round that improves is kept, and the loop stops after three rounds", async () => {
  const more: Spec = {
    ...spec,
    checks: [
      ...spec.checks,
      { id: "has-alpha", file: "test/checkout.test.js", pattern: "alpha", must: "match", why: "x" },
      { id: "has-beta", file: "test/checkout.test.js", pattern: "beta", must: "match", why: "x" },
    ],
  };
  const model = roundsModel([
    { edits: [checkoutFix], handoff: "Round 1." },
    { edits: [{ file: "test/checkout.test.js", content: "test(() => total([], [], 'NOPE'));\n" }], handoff: "Round 2." },
    { edits: [{ file: "test/checkout.test.js", find: "'NOPE'", replace: "'alpha'" }], handoff: "Round 3." },
    { edits: [{ file: "test/checkout.test.js", find: "total(", replace: "beta total(" }], handoff: "Never asked." },
  ]);
  const { outcome } = await withRounds(model, more);
  assert.equal(model.implementerCalls().length, 3, "1 + EXTRA_ROUNDS, never more");
  assert.equal(outcome.headline, "Not ready after 3 rounds: 1 of 4 code checks failed.");
  assert.deepEqual(outcome.rounds.map((r) => [r.issues, r.kept]), [[3, false], [2, false], [1, true]]);
  assert.equal(outcome.rounds.at(-1)!.stopped, "all 3 rounds used");
});

test("a round runs only when the money left covers it, and the run stops at the cap", async () => {
  // The reviewers cost $0.90 each in round 1, so $0.26 of the $3.00 is left: the implementer
  // may have half, $0.13, and its worst case (8,000 output tokens alone) is more than that.
  const model = roundsModel([{ edits: [checkoutFix], handoff: "Round 1." }, { edits: [testFile], handoff: "Never asked." }], () => ({}), 0.9);
  const { outcome, runs } = await withRounds(model);
  assert.equal(model.implementerCalls().length, 1, "no call that does not fit");
  assert.equal(outcome.rounds.length, 1);
  assert.equal(outcome.rounds[0]!.stopped, "out of budget: $0.26 left of the run's $3.00");
  assert.equal(outcome.headline, "Not ready: 1 of 2 code checks failed.");
  assert.ok(Math.abs((runs[0]![5] as number) - 2.74) < 1e-9);
  assert.ok(outcome.costUsd <= 3);
});

test("no round for what code cannot fix: a refused edit, an empty proposal, a failed implementer", async () => {
  for (const reply of [
    { edits: [{ file: ".github/workflows/ci.yml", content: "on: push\n" }, ...goodEdits], handoff: "Also CI." },
    { edits: [], handoff: "The spec does not allow the file the fix needs." },
    "not json",
  ]) {
    const model = roundsModel([reply, { edits: goodEdits, handoff: "Never asked." }]);
    // A string reply is sent as JSON text, which is not the object asked for.
    const { outcome } = await withRounds(model);
    assert.equal(model.implementerCalls().length, 1, JSON.stringify(reply));
    assert.equal(outcome.rounds.length, 1);
    assert.notEqual(outcome.status, "ready");
  }
  // Tests that time out are the environment's problem, not the change's: no round either.
  const repo = makeTarget();
  try {
    const { db } = fakeDb();
    const model = roundsModel([{ edits: [checkoutFix], handoff: "Round 1." }, { edits: [testFile], handoff: "Never asked." }]);
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    const run = async (request: { patch?: string }) => ({
      exitCode: request.patch ? null : 0, passed: !request.patch, timedOut: Boolean(request.patch), outputTooLarge: false, killed: false,
      outputTail: "", outputBytes: 0, durationMs: 1, reports: {},
    });
    const outcome = await runImplement({ db, config, callModel: model.callModel, tests: { suites: [{ name: "your test setup", image: "devcrew-test/shop", command: ["node", "--test"] }], run: run as never } }, spec, planned);
    assert.equal(model.implementerCalls().length, 1, "a timeout is not sent back");
    assert.equal(outcome.rounds[0]!.stopped, "what is left needs a person, not another round");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("with several suites (v5, E3), ready needs every one; a failing suite is its own reason", async () => {
  const suites = [
    { name: ".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", image: "devcrew-test/shop-dotnet-shop.tests:1", command: ["/devcrew/run-tests"] },
    { name: "Node (karma) in shop.client", image: "devcrew-test/shop-node-shop.client:1", command: ["/devcrew/run-tests"] },
  ];
  for (const nodeBreaks of [false, true]) {
    const repo = makeTarget();
    try {
      const { db, runs } = fakeDb();
      const { callModel } = fakeModel({ edits: goodEdits, handoff: "Done." });
      const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
      const images: string[] = [];
      const run = async (request: { patch?: string; image: string }) => {
        images.push(request.image);
        const exit = nodeBreaks && request.patch && request.image.includes("node") ? 1 : 0;
        return { exitCode: exit, passed: exit === 0, timedOut: false, outputTooLarge: false, killed: false, outputTail: exit ? "FAILED cart" : "ok", outputBytes: 2, durationMs: 300, reports: {} };
      };
      const outcome = await runImplement({ db, config, callModel, tests: { suites, run: run as never }, extraRounds: 0 }, spec, planned);
      assert.deepEqual([...new Set(images)], ["devcrew-test/shop-dotnet-shop.tests:1", "devcrew-test/shop-node-shop.client:1"], "both suites ran");
      const tests = JSON.parse(runs[0]![7] as string).tests;
      assert.deepEqual(tests.suites.map((s: { suite: string; verdict: string }) => [s.suite, s.verdict]), [
        [".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", "passed"],
        ["Node (karma) in shop.client", nodeBreaks ? "failed" : "passed"],
      ]);
      if (!nodeBreaks) {
        assert.equal(outcome.status, "ready");
        assert.equal(tests.verdict, "passed");
      } else {
        assert.equal(outcome.status, "not ready");
        assert.deepEqual(outcome.reasons, ["the tests in Node (karma) in shop.client: the project's tests fail with the proposal and passed on the base (exit 1)"]);
        assert.match(describeOutcome(outcome), /Tests in Node \(karma\) in shop\.client \(\/devcrew\/run-tests in devcrew-test\/shop-node-shop\.client:1\): failed\./);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("a fix round gets a big changed file as its changed parts, and the build errors of every failing suite", () => {
  const big = "x".repeat(20_000);
  const patch = "diff --git a/i18n/en.json b/i18n/en.json\n@@ -1 +1,2 @@\n x\n+y\ndiff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const karmaTail = "Error: src/app/a.component.ts:12:3 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.";
  const suite = (name: string, verdict: string, tail: string) => ({
    suite: name, verdict: verdict as never, ok: verdict === "passed", summary: "", image: "", command: [], newFailures: [],
    proposal: { exitCode: verdict === "passed" ? 0 : 1, timedOut: false, durationMs: 1, outputTail: tail },
  });
  const feedback = feedbackOf({
    edits: { handoff: "", accepted: [], refused: [], files: new Map([["i18n/en.json", big], ["src/a.ts", "b"]]), created: new Set(), outside: [] } as never,
    patch,
    tests: {
      verdict: "failed", ok: false, summary: "1 of 2 suites are not passing", image: "", command: [], newFailures: [],
      suites: [suite("Karma", "failed", karmaTail), suite(".NET", "passed", "error CS0103: not this one, it passed")],
    } as never,
    reasons: [],
    failed: false,
  });
  assert.deepEqual([...(feedback.excerpts ?? new Map()).keys()], ["i18n/en.json"], "only the big file is cut to its changed parts");
  assert.match(feedback.excerpts!.get("i18n/en.json")!, /^diff --git a\/i18n\/en\.json[\s\S]*\+y$/);
  assert.deepEqual(feedback.tests?.errors, ["src/app/a.component.ts:12:3 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'."]);
});

// ---- a run that is cut off counts what it spent, and carries on from its last step (2026-11-22) ------------------

/** A checkpoint store kept in memory, through the same plain JSON the database holds. */
function memoryStore() {
  let data: unknown;
  const store: CheckpointStore & { saved: () => unknown } = {
    load: async () => (data === undefined ? undefined : fromStored(data)),
    save: async (d) => void (data = toStored(d)),
    saved: () => (data === undefined ? undefined : fromStored(data)),
  };
  return store;
}
const passing = async () => ({ exitCode: 0, passed: true, timedOut: false, outputTooLarge: false, killed: false, outputTail: "ok", outputBytes: 2, durationMs: 300, reports: {} });
const yourSetup = { name: "your test setup", image: "devcrew-test/shop", command: ["node", "--test"] };

test("a run cut off in its tests has already counted what it spent, and carries on with the tests alone", async () => {
  const repo = makeTarget();
  try {
    const store = memoryStore();
    const { db, runs } = fakeDb();
    const first = fakeModel({ edits: goodEdits, handoff: "Unknown codes now charge the full price." });
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    // The server stops while the tests run (2026-11-22): the run never gets to its end.
    let rowAtTests: unknown[] | undefined;
    const stopped = async () => {
      rowAtTests = [...runs[0]!];
      throw new Error("server stopped");
    };
    await assert.rejects(
      runImplement({ db, config, callModel: first.callModel, tests: { suites: [yourSetup], run: stopped as never }, extraRounds: 0, checkpoint: store }, spec, planned),
      /server stopped/,
    );
    // Before the tests began, the run's row already held what the implementer and the review cost.
    assert.ok(Math.abs((rowAtTests![5] as number) - (0.04 + 3 * 0.05)) < 1e-9, `the row held ${rowAtTests![5]}`);
    assert.equal((store.saved() as { stage: string }).stage, "reviewed");

    // Carrying on: nothing is written or reviewed again; only the tests run.
    const second = fakeModel({ edits: goodEdits, handoff: "Unknown codes now charge the full price." });
    const ran: string[] = [];
    const tests = async (request: { patch?: string }) => (ran.push(request.patch ? "changed code" : "old code"), passing());
    const lines: string[] = [];
    const again = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    const outcome = await runImplement(
      { db, config, callModel: second.callModel, tests: { suites: [yourSetup], run: tests as never }, extraRounds: 0, checkpoint: store, onActivity: (l) => lines.push(l.text) },
      spec,
      again,
    );
    assert.equal(second.requests.length, 0, "no model call: the change and its review were saved");
    assert.deepEqual(ran.sort(), ["changed code", "old code"]);
    assert.equal(outcome.status, "ready");
    assert.match(outcome.patch!, /coupons\.find/);
    assert.equal(outcome.rounds.length, 1);
    assert.match(lines[0]!, /^Carrying on where the cut-off run stopped: round 1's change was written, checked and reviewed/);
    assert.ok(lines.includes("The project's tests: passed."), `one suite says how it went: ${lines.join(" | ")}`);
    // The proposal's cost is the whole work's; the run log counts each dollar once, in the run that spent it.
    assert.ok(Math.abs(outcome.costUsd - 0.19) < 1e-9, `${outcome.costUsd}`);
    assert.equal(runs.length, 2);
    assert.ok(Math.abs((runs[0]![5] as number) - 0.19) < 1e-9, "the cut-off run's row keeps what it spent");
    assert.equal(runs[1]![5], 0, "the run that carried on spent nothing new");
    assert.equal(runs[1]![6], true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a run cut off between rounds carries on with the next round, and a changed spec starts afresh", async () => {
  const repo = makeTarget();
  try {
    const store = memoryStore();
    const { db } = fakeDb();
    // Round 1 forgets the test (a check fails); the server stops while round 2 is being written: its call never
    // comes back, as when the process is gone (a stopped process throws nothing, it just ends).
    let calls = 0;
    const cut: CallModel = async (request) => {
      if (/You are the implementer/.test(request.system) && ++calls === 2) return new Promise(() => {});
      return roundsModel([{ edits: [checkoutFix], handoff: "Unknown codes now charge the full price." }]).callModel(request);
    };
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    void runImplement({ db, config, callModel: cut, checkpoint: store }, spec, planned);
    for (let waited = 0; calls < 2 && waited < 5000; waited += 20) await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 2, "round 2 was being written when it stopped");
    assert.deepEqual([(store.saved() as { stage: string }).stage, (store.saved() as { round: number }).round], ["tested", 1]);

    // Carrying on: straight to round 2, with round 1's proposal and its feedback.
    const model = roundsModel([{ edits: [testFile], handoff: "Added the missing test." }]);
    const outcome = await runImplement({ db, config, callModel: model.callModel, checkpoint: store }, spec, await planImplement({ db, config, searchAvailable: false }, repo, "main", spec));
    assert.equal(model.implementerCalls().length, 1, "round 1 is not written again");
    assert.match(model.implementerCalls()[0]!.system, /This is a feedback round\./);
    assert.equal(outcome.status, "ready");
    assert.deepEqual(outcome.rounds.map((r) => [r.round, r.verdict, r.kept]), [[1, "not ready", false], [2, "ready", true]]);
    assert.match(outcome.patch!, /coupons\.find/);
    assert.match(outcome.patch!, /^\+\+\+ b\/test\/checkout\.test\.js$/m);

    // Another spec (or base) is another run: its saved steps are not used.
    const other = { ...spec, goal: "Something else." };
    const fresh = roundsModel([{ edits: goodEdits, handoff: "Done." }]);
    await runImplement({ db, config, callModel: fresh.callModel, checkpoint: store }, other, await planImplement({ db, config, searchAvailable: false }, repo, "main", other));
    assert.equal(fresh.implementerCalls().length, 1);
    assert.doesNotMatch(fresh.implementerCalls()[0]!.system, /feedback round/, "written from the start");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("fixing a finished run's proposal carries on from its saved steps, with the person's note and its own spending (2026-11-23)", async () => {
  const repo = makeTarget();
  try {
    const store = memoryStore();
    const { db, runs } = fakeDb();
    // The first run: round 1 forgets the test (a check fails); round 2 tries a generated file, which is refused, so
    // round 1's proposal stands and the run ends not ready.
    const first = roundsModel([
      { edits: [checkoutFix], handoff: "Unknown codes now charge the full price." },
      { edits: [{ file: "src/Order.Designer.cs", content: "// generated\n" }], handoff: "Tried the generated file." },
    ]);
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    const before = await runImplement({ db, config, callModel: first.callModel, checkpoint: store }, spec, planned);
    assert.equal(before.status, "not ready");
    assert.deepEqual(before.rounds.map((r) => [r.round, r.kept]), [[1, true], [2, false]]);
    // The round's own refused edits are kept with it, so the page can say what stopped it.
    assert.deepEqual(before.rounds[1]!.refused!.map((r) => r.file), ["src/Order.Designer.cs"]);
    assert.deepEqual(before.rounds[0]!.refused, []);

    // Without saved steps there is nothing to fix from: it says so before any call.
    const none = roundsModel([]);
    await assert.rejects(
      runImplement({ db, config, callModel: none.callModel, fix: { lastRound: 4, fresh: true } }, spec, planned),
      /no saved steps for this proposal to fix it from/,
    );
    assert.equal(none.requests.length, 0);

    // The fix: straight to round 3 on round 1's proposal, with the person's note fenced in the prompt.
    const fix = roundsModel([{ edits: [testFile], handoff: "Added the missing test." }]);
    const lines: string[] = [];
    const outcome = await runImplement(
      { db, config, callModel: fix.callModel, checkpoint: store, onActivity: (a) => lines.push(a.text), fix: { lastRound: 4, note: "Add the test the check asks for.", fresh: true } },
      spec,
      await planImplement({ db, config, searchAvailable: false }, repo, "main", spec),
    );
    assert.equal(fix.implementerCalls().length, 1, "rounds 1 and 2 are not written again");
    const call = fix.implementerCalls()[0]!;
    assert.match(call.system, /This is a feedback round\./);
    assert.match(call.system, /The person who asked for this round adds a note in <note-BOUNDARY>/);
    assert.doesNotMatch(call.system, /Add the test the check asks for/, "the note never reaches the system prompt");
    assert.match(call.user, /<note-([0-9a-f]{12})>\nAdd the test the check asks for\.\n<\/note-\1>/);
    assert.match(lines[0]!, /^Fixing the proposal from its saved work: 2 rounds were done; up to 2 more rounds now\.$/);
    assert.equal(outcome.status, "ready");
    assert.deepEqual(outcome.rounds.map((r) => [r.round, r.kept, r.note ?? null]), [[1, false, null], [2, false, null], [3, true, "Add the test the check asks for."]]);
    assert.match(outcome.patch!, /coupons\.find/);
    assert.match(outcome.patch!, /^\+\+\+ b\/test\/checkout\.test\.js$/m);
    // Its own spending only: one implementer call and one review; the first run's row keeps its own.
    assert.ok(Math.abs(outcome.costUsd - 0.19) < 1e-9, `${outcome.costUsd}`);
    assert.equal(runs.length, 2, "the run that had no saved steps wrote no row");
    assert.ok(Math.abs((runs[1]![5] as number) - 0.19) < 1e-9);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a fix is tried even when what was left looked like it needed a person, but never past its last round", async () => {
  const repo = makeTarget();
  try {
    const store = memoryStore();
    const { db } = fakeDb();
    // Round 1 changes nothing: not fixable by another round on its own, so the first run stops after it.
    const first = roundsModel([{ edits: [], handoff: "I could not see enough." }]);
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    const before = await runImplement({ db, config, callModel: first.callModel, checkpoint: store }, spec, planned);
    assert.equal(first.implementerCalls().length, 1);
    assert.equal(before.rounds[0]!.stopped, "what is left needs a person, not another round");
    assert.equal(before.status, "not ready");

    // Asked by a person, one more round runs, and the fix stops at its last round however it came out.
    const fix = roundsModel([{ edits: [checkoutFix], handoff: "Now the change." }, { edits: [testFile], handoff: "Never asked." }]);
    const outcome = await runImplement({ db, config, callModel: fix.callModel, checkpoint: store, fix: { lastRound: 2, fresh: true } }, spec, planned);
    assert.equal(fix.implementerCalls().length, 1, "one round, up to lastRound 2");
    assert.equal(outcome.rounds.length, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// --- Migrations made by dotnet ef (2026-11-23) ---

function makeEfTarget(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-ef-"));
  git(repo, "init", "-q", "-b", "main");
  for (const dir of ["Shop.Data/Migrations", "Shop.Server"]) mkdirSync(path.join(repo, dir), { recursive: true });
  writeFileSync(path.join(repo, "Shop.Data/Shop.Data.csproj"), "<Project />\n");
  writeFileSync(path.join(repo, "Shop.Server/Shop.Server.csproj"), "<Project />\n");
  writeFileSync(path.join(repo, "Shop.Data/Order.cs"), "public class Order {}\n");
  // Kept with CRLF breaks, as a Windows project keeps its migrations: what dotnet ef writes must keep them.
  writeFileSync(path.join(repo, "Shop.Data/Migrations/ShopModelSnapshot.cs"), "partial class ShopModelSnapshot\r\n{\r\n}\r\n");
  // Committed as written: a git set to turn CRLF into LF (as on Windows) would otherwise store LF.
  git(repo, "-c", "core.autocrlf=false", "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return repo;
}

const efSpec: Spec = {
  ticket: "Orders need a note.",
  goal: "An order keeps a note.",
  files: ["Shop.Data/Order.cs", "Shop.Data/Migrations/*"],
  checks: [{ id: "order-note", file: "Shop.Data/Order.cs", pattern: "Note", must: "match", why: "the order has a note" }],
  forYou: [],
};
const MIGRATION = "Shop.Data/Migrations/20261123120000_AddOrderNote.cs";
const SNAPSHOT = "Shop.Data/Migrations/ShopModelSnapshot.cs";

/** The implementer asks for the migration and adds the note; the reviewers find nothing. */
const efModel = (asks = true): CallModel => async (request) => {
  const usage = { inputTokens: 1000, outputTokens: 100, apiDurationMs: 500, modelsUsed: ["claude-opus-5-5"], costUsd: 0.04 };
  if (/You are the implementer/.test(request.system)) {
    if (asks) await request.tools!.list.find((t) => t.name === "add_migration")!.run({ name: "AddOrderNote", project: "Shop.Data/Shop.Data.csproj", startup_project: "Shop.Server/Shop.Server.csproj" });
    return { ...usage, text: JSON.stringify({ edits: [{ file: "Shop.Data/Order.cs", find: "public class Order {}", replace: "public class Order { public string? Note { get; set; } }" }], handoff: "Added the note." }) };
  }
  return { ...usage, costUsd: 0.01, text: '{"findings": []}' };
};

/** A fake sandbox: dotnet ef writes a migration and changes the snapshot; tests pass. */
function efBox(ef: Partial<Awaited<ReturnType<typeof passing>>> = {}) {
  const seen: { script?: string; patch?: string }[] = [];
  const run = async (request: { script?: string; patch?: string }) => {
    seen.push({ script: request.script, patch: request.patch });
    if (request.script?.includes("dotnet-ef migrations add")) {
      return {
        ...(await passing()),
        reports: {
          "devcrew-migration.txt": `gen-1\t${MIGRATION}\ngen-2\t${SNAPSHOT}\n`,
          "gen-1": "public partial class AddOrderNote : Migration\n{\n}\n",
          "gen-2": "partial class ShopModelSnapshot\n{\n  // Note\n}\n",
        },
        ...ef,
      };
    }
    return passing();
  };
  const suites = [{ name: ".NET", image: "devcrew-test/shop-dotnet", command: ["/devcrew/run-tests"], script: "#!/bin/sh\n", dotnet: true as const }];
  return { seen, tests: { suites, run: run as never } };
}

test("a migration the implementer asks for is made by dotnet ef in the .NET box and joins the change", async () => {
  const repo = makeEfTarget();
  try {
    const { db } = fakeDb();
    const box = efBox();
    const requests: ModelRequest[] = [];
    const model = efModel();
    const callModel: CallModel = async (request) => (requests.push(request), model(request));
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", efSpec);
    const outcome = await runImplement({ db, config, callModel, tests: box.tests, extraRounds: 0 }, efSpec, planned);
    // Offered because the spec allows the migrations folder, and explained in the system prompt.
    const implementer = requests.find((r) => /You are the implementer/.test(r.system))!;
    assert.ok(implementer.tools!.list.some((t) => t.name === "add_migration"));
    assert.match(implementer.system, /add_migration \{"name", "project", "startup_project"\}/);
    assert.equal(outcome.status, "ready", outcome.headline);
    assert.deepEqual(outcome.edits!.generated, [MIGRATION, SNAPSHOT]);
    assert.deepEqual(outcome.edits!.migration, { name: "AddOrderNote", project: "Shop.Data/Shop.Data.csproj", startupProject: "Shop.Server/Shop.Server.csproj" });
    // dotnet ef ran on the change without any migration file; the tests ran on the change with them.
    const [ef, ...testRuns] = box.seen;
    assert.match(ef!.script!, /dotnet-ef migrations add 'AddOrderNote'/);
    assert.match(ef!.patch!, /\+\+\+ b\/Shop\.Data\/Order\.cs/);
    assert.doesNotMatch(ef!.patch!, /Migrations/);
    assert.ok(testRuns.some((r) => r.patch?.includes(`+++ b/${MIGRATION}`) && r.patch.includes(`+++ b/${SNAPSHOT}`)), "the tests ran with the migration");
    // The project's CRLF snapshot keeps CRLF; the new migration takes it too.
    assert.match(outcome.edits!.files.get(SNAPSHOT)!, /\{\r\n {2}\/\/ Note\r\n\}\r\n$/);
    assert.ok(outcome.edits!.created.has(MIGRATION));
    assert.ok(!outcome.edits!.created.has(SNAPSHOT));
    const saved = JSON.parse(proposalFiles(config, efSpec, planned, outcome)["result.json"]!);
    assert.deepEqual(saved.edits.generated, [MIGRATION, SNAPSHOT]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a migration dotnet ef could not make is a reason another round can fix; without a .NET box it needs a person", async () => {
  const repo = makeEfTarget();
  try {
    const { db } = fakeDb();
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", efSpec);
    const failing = efBox({ exitCode: 1, passed: false, outputTail: "Build FAILED.\nerror CS1002: ; expected", reports: {} });
    const failed = await runImplement({ db, config, callModel: efModel(), tests: failing.tests, extraRounds: 0 }, efSpec, planned);
    assert.equal(failed.status, "not ready");
    assert.deepEqual(failed.reasons, ["the migration AddOrderNote could not be made: dotnet ef migrations add AddOrderNote failed (exit 1):"]);
    assert.equal(failed.edits!.generated, undefined, "no file of a failed run is kept");
    // The next round is told what dotnet ef said.
    const feedback = feedbackOf({ ...failed, reasons: [], failed: false, migrationError: "dotnet ef migrations add AddOrderNote failed (exit 1):\nerror CS1002: ; expected" });
    assert.deepEqual(feedback.migration, { name: "AddOrderNote", made: [], error: "dotnet ef migrations add AddOrderNote failed (exit 1):\nerror CS1002: ; expected" });

    const noBox = await runImplement({ db, config, callModel: efModel(), tests: { suites: [], run: passing as never }, extraRounds: 0 }, efSpec, planned);
    assert.deepEqual(noBox.reasons, ["the migration AddOrderNote could not be made: this project has no .NET test box to make it in"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
