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
import type { CallModel, ModelRequest } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { planImplement, proposalFiles, runImplement } from "./implement.ts";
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
  const runs: unknown[][] = [];
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent }] };
      if (sql.includes("INSERT INTO runs")) runs.push(params ?? []);
      return { rows: [], rowCount: 0 };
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
      return { ...usage, costUsd: 0.04, text: typeof implementer === "string" ? implementer : JSON.stringify(implementer) };
    }
    const kind = /You are the (\w+) reviewer/.exec(request.system)![1]!;
    return { ...usage, costUsd: 0.05, text: JSON.stringify({ findings: findings[kind] ?? [] }) };
  };
  return { callModel, requests };
}

/**
 * Plans and runs implement on a fresh target, and checks that the target is as
 * it was. That the scratch repository is removed is proven in proposal.test.ts,
 * with a scratch folder of its own: counting them in the shared temp folder
 * here would race with that file's tests.
 */
async function implement(implementer: unknown, options: { findings?: Record<string, unknown[]>; spec?: Spec } = {}) {
  const repo = makeTarget();
  try {
    const before = snapshot(repo);
    const { db, runs } = fakeDb();
    const { callModel, requests } = fakeModel(implementer, options.findings);
    const used = options.spec ?? spec;
    const planned = await planImplement({ db, config, searchAvailable: false }, repo, "main", used);
    const outcome = await runImplement({ db, config, callModel }, used, planned);
    assert.deepEqual(snapshot(repo), before, "the target repository is unchanged, .git included");
    return { outcome, runs, requests, planned, files: proposalFiles(config, used, planned, outcome) };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("a ready proposal: built, checked, reviewed, logged as one run, and the target untouched", async () => {
  const { outcome, runs, requests, planned, files } = await implement({ edits: goodEdits, handoff: "Unknown codes now charge the full price." });
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.headline, "Ready for you to look at: 2 files changed, all 2 code checks passed, no blocker in the review.");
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
    const runs: unknown[][] = [];
    let sums = 0;
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        // The plan reads the month once; the review's read, after the implementer, fails.
        if (sql.includes("SUM(cost_usd)")) {
          if (++sums > 1) throw new Error("connection lost");
          return { rows: [{ spent: 0 }] };
        }
        if (sql.includes("INSERT INTO runs")) runs.push(params ?? []);
        return { rows: [], rowCount: 0 };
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
      const outcome = await runImplement({ db, config, callModel, tests: { setup, run: fake.run as never } }, spec, planned);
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
