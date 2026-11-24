// A plan's specs side by side, with the real implement run, a fake model and
// a fake database, on a real throwaway repository: the total cap holds
// however the runs overlap, and one failure does not stop the others.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { CallModel, ModelRequest } from "./agent.ts";
import { BudgetError } from "./budget.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { fakeRuns } from "./fake-runs.ts";
import { type PlanItem, runPlanSpecs } from "./plan-run.ts";
import { stackProposals } from "./pr-branch.ts";
import type { Spec } from "./spec.ts";

const configWith = (plan: number) =>
  parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234", DEVCREW_MAX_USD_PER_MONTH: "20", DEVCREW_MAX_USD_PER_PLAN: String(plan) });

function makeTarget(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-plan-run-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  for (const n of [1, 2, 3, 4]) writeFileSync(path.join(repo, `src/f${n}.js`), `module.exports = ${n};\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return repo;
}

/** Spec n changes src/fn.js; its check passes when the edit is made. */
const specFor = (n: number): Spec => ({
  ticket: `Ticket ${n}.`,
  goal: `Export ${n * 10} from f${n}.`,
  files: [`src/f${n}.js`],
  checks: [{ id: `f${n}`, file: `src/f${n}.js`, pattern: `= ${n * 10};`, must: "match", why: "the new value" }],
  forYou: [],
});
const items = (n: number): PlanItem[] => Array.from({ length: n }, (_, i) => ({ name: `spec-${i + 1}.json`, spec: specFor(i + 1) }));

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

/**
 * A fake model that takes 30 ms a call, so runs overlap, and charges what a
 * call asks for, never more than its maxUsd (as the real one is stopped at).
 * The implementer answers ticket n with the edit spec n needs, or `replyFor(n)`.
 */
function fakeModel(price: { implementer: number; reviewer: number }, replyFor: (n: number) => unknown = () => undefined) {
  const requests: ModelRequest[] = [];
  let inFlight = 0;
  let peak = 0;
  const callModel: CallModel = async (request) => {
    requests.push(request);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 30));
    inFlight--;
    const usage = { inputTokens: 1000, outputTokens: 100, apiDurationMs: 30, modelsUsed: ["claude-opus-5-5"] };
    if (/You are the implementer/.test(request.system)) {
      const n = Number(/Ticket (\d+)\./.exec(request.user)![1]);
      const reply = replyFor(n) ?? { edits: [{ file: `src/f${n}.js`, find: `= ${n};`, replace: `= ${n * 10};` }], handoff: `Set f${n}.` };
      return { ...usage, costUsd: Math.min(price.implementer, request.maxUsd), text: typeof reply === "string" ? reply : JSON.stringify(reply) };
    }
    return { ...usage, costUsd: Math.min(price.reviewer, request.maxUsd), text: '{"findings": []}' };
  };
  return { callModel, requests, peak: () => peak };
}

test("specs run two at a time, each with its own proposal, and the reservations never pass the plan's total", async () => {
  const repo = makeTarget();
  try {
    const { db, runs } = fakeDb();
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 });
    const saved: string[] = [];
    const lines: string[] = [];
    const result = await runPlanSpecs(
      { db, config: configWith(8), callModel: model.callModel, repoPath: repo, base: "main", save: async (item) => (saved.push(item.name), `proposals/${item.name}`), log: (l) => lines.push(l) },
      items(3),
    );
    assert.deepEqual(result.items.map((r) => [r.name, r.state, r.state === "done" ? r.outcome.status : ""]), [
      ["spec-1.json", "done", "ready"],
      ["spec-2.json", "done", "ready"],
      ["spec-3.json", "done", "ready"],
    ]);
    assert.deepEqual(saved.sort(), ["spec-1.json", "spec-2.json", "spec-3.json"], "each writes its own proposal");
    assert.equal(result.peakRunning, 2, "two at a time");
    assert.ok(model.peak() >= 2, "the model calls really overlapped");
    assert.equal(result.peakReservedUsd, 6, "two full $3 allowances; the third waits for one to end");
    assert.ok(result.peakReservedUsd <= result.totalUsd);
    assert.equal(runs.length, 3, "one implement run logged per spec");
    assert.ok(Math.abs(result.spentUsd - 3 * 0.19) < 1e-9, `spent ${result.spentUsd}`);
    assert.deepEqual(lines.filter((l) => l.startsWith("START")).length, 3);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a small total: specs share what is left, every call stays inside its spec's reservation, and the rest is skipped", async () => {
  const repo = makeTarget();
  try {
    const { db } = fakeDb();
    // Each spec spends about $2.20 when it can: $1.00 implementer, $0.40 per reviewer.
    const model = fakeModel({ implementer: 1.0, reviewer: 0.4 });
    const result = await runPlanSpecs({ db, config: configWith(5), callModel: model.callModel, repoPath: repo, base: "main" }, items(4));
    assert.equal(result.totalUsd, 5);
    assert.ok(result.peakReservedUsd <= 5 + 1e-9, `peak reserved ${result.peakReservedUsd}`);
    assert.ok(result.spentUsd <= 5 + 1e-9, `spent ${result.spentUsd}`);
    assert.equal(result.peakRunning, 1, "with $5, a second full $3 allowance never fits while one runs");
    const states = result.items.map((r) => r.state);
    assert.deepEqual(states.slice(0, 2), ["done", "done"]);
    assert.equal(states.at(-1), "skipped", "the last spec finds the plan's money spent");
    const last = result.items.at(-1)!;
    assert.match(last.state === "skipped" ? last.reason : "", /out of the plan's budget|cannot be implemented within/);
    // Every model call asked for no more than what its spec had reserved, and the sum of what was charged is the total spent.
    const charged = result.items.reduce((sum, r) => sum + (r.state === "done" ? r.outcome.costUsd : 0), 0);
    assert.ok(Math.abs(charged - result.spentUsd) < 1e-9);
    for (const r of result.items) {
      if (r.state === "done") assert.ok(r.outcome.costUsd <= r.allowanceUsd + 1e-9, `${r.name}: $${r.outcome.costUsd} of $${r.allowanceUsd}`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("one failure does not stop the others", async () => {
  const repo = makeTarget();
  try {
    const { db } = fakeDb();
    // Spec 2's implementer reply cannot be read (cut off part-way); spec 1's proposal cannot be saved.
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 }, (n) => (n === 2 ? '{"edits": [{"file": "src/f2.js", "find": "x' : undefined));
    const result = await runPlanSpecs(
      {
        db,
        config: configWith(8),
        callModel: model.callModel,
        repoPath: repo,
        base: "main",
        save: async (item) => {
          if (item.name === "spec-1.json") throw new Error("disk full");
          return `proposals/${item.name}`;
        },
      },
      items(4),
    );
    const view = result.items.map((r) => [r.name, r.state, r.state === "done" ? r.outcome.status : r.state === "error" ? r.error : r.reason]);
    assert.deepEqual(view, [
      ["spec-1.json", "error", "its proposal could not be saved: disk full"],
      ["spec-2.json", "done", "failed"],
      ["spec-3.json", "done", "ready"],
      ["spec-4.json", "done", "ready"],
    ]);
    // The failed save still spent its run's money, and it is counted.
    const first = result.items[0]!;
    assert.ok(first.state === "error" && Math.abs(first.costUsd - 0.19) < 1e-9);
    assert.ok(Math.abs(result.spentUsd - (0.19 + 0.04 + 0.19 + 0.19)) < 1e-9, `spent ${result.spentUsd}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a month that is used up stops the plan before any call", async () => {
  const repo = makeTarget();
  try {
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 });
    await assert.rejects(runPlanSpecs({ db: fakeDb(20).db, config: configWith(8), callModel: model.callModel, repoPath: repo, base: "main" }, items(2)), BudgetError);
    assert.equal(model.requests.length, 0);
    // With $1 left of the month, the plan's total is $1, not $8.
    const { db } = fakeDb(19);
    const result = await runPlanSpecs({ db, config: configWith(8), callModel: model.callModel, repoPath: repo, base: "main" }, items(1));
    assert.equal(result.totalUsd, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("from a plan folder, approved specs are run, each after the specs it builds on", async () => {
  const { readPlanFolder } = await import("./plan-run.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-plan-folder-"));
  try {
    const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
    write("plan.json", {
      specs: [
        { number: 1, file: "spec-1.json", after: [] },
        { number: 2, file: "spec-2.json", after: [] },
        { number: 3, file: "spec-3.json", after: [1] },
        { number: 4, file: "../secret.json", after: [] },
      ],
      shared: [],
    });
    write("spec-1.json", specFor(1)); // approved: the draft line was deleted
    write("spec-2.json", { draft: "This spec was drafted…", ...specFor(2) }); // still a draft
    write("spec-3.json", specFor(3));
    const { run, notRun } = await readPlanFolder(dir);
    // Spec 3 builds on spec 1: it runs after it, on its proposal (D11), no longer left for after a merge.
    assert.deepEqual(run.map((r) => [r.name, r.after ?? []]), [["spec-1.json", []], ["spec-3.json", ["spec-1.json"]]]);
    assert.deepEqual(run[0]!.spec, { ...specFor(1), decisions: [] });
    assert.deepEqual(notRun.map((n) => n.name), ["spec-2.json", "../secret.json"]);
    assert.match(notRun[0]!.reason, /^not approved: it is still a draft/);
    assert.match(notRun[1]!.reason, /not a spec file of this plan/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("specs that build on others run as their own agents on the proposals they wait for; the rest run side by side (D11)", async () => {
  // Approved by Abdulrahman, 2026-11-22: "each have its own agent". Spec 2 edits what spec 1 wrote, so it can only
  // pass if it really starts from spec 1's proposal; spec 3 builds on nothing and runs beside spec 1.
  const repo = makeTarget();
  const stacks = mkdtempSync(path.join(tmpdir(), "devcrew-stacks-"));
  try {
    const { db } = fakeDb();
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
    const onTop: Spec = { ...specFor(2), goal: "Raise f1 again.", files: ["src/f1.js"], checks: [{ id: "f1-again", file: "src/f1.js", pattern: "= 100;", must: "match", why: "built on spec 1" }] };
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 }, (n) =>
      n === 2 ? { edits: [{ file: "src/f1.js", find: "= 10;", replace: "= 100;" }], handoff: "On top of spec 1." } : n === 4 ? "not json" : undefined,
    );
    const lines: string[] = [];
    const plan: PlanItem[] = [
      { name: "spec-1.json", spec: specFor(1) },
      { name: "spec-2.json", spec: onTop, after: ["spec-1.json"] },
      { name: "spec-3.json", spec: specFor(3) },
      { name: "spec-4.json", spec: specFor(4) },
      { name: "spec-5.json", spec: specFor(1), after: ["spec-4.json"] },
      { name: "spec-6.json", spec: specFor(1), after: ["spec-9.json"] },
    ];
    const result = await runPlanSpecs(
      {
        db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", log: (l) => lines.push(l),
        stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }),
      },
      plan,
    );
    const summary = result.items.map((r) => [r.name, r.state, r.state === "done" ? r.outcome.status : r.state === "skipped" ? r.reason : r.error]);
    assert.deepEqual(summary.slice(0, 3), [["spec-1.json", "done", "ready"], ["spec-2.json", "done", "ready"], ["spec-3.json", "done", "ready"]]);
    const second = result.items[1]!;
    assert.ok(second.state === "done");
    assert.deepEqual(second.stackedOn, ["spec-1.json"]);
    assert.match(second.outcome.patch ?? "", /-module\.exports = 10;\n\+module\.exports = 100;/, "its change is on top of spec 1's, not the base");
    assert.ok(lines.includes("STACK spec-2.json: on spec-1.json"));
    assert.deepEqual(summary[4], ["spec-5.json", "skipped", "it builds on spec-4.json, which did not end ready, so there is nothing sound to build on"]);
    assert.deepEqual(summary[5], ["spec-6.json", "skipped", "it builds on spec-9.json, which is not in this run, and it has no ready proposal on this base to build on"]);
    // The target repository was only read: no new commits or refs there.
    assert.equal(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: repo, encoding: "utf8" }).trim(), "1");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stacks, { recursive: true, force: true });
  }
});

test("two specs that start together stack on the same new copy without colliding", async () => {
  // ReelHub's WhatsApp plan, 2026-11-22: specs 2 and 3 both build on spec 1 and started at once; both ran "git init"
  // on the new copy, and spec-2 stopped with "File exists". Stacking now takes turns per copy.
  const repo = makeTarget();
  const stacks = mkdtempSync(path.join(tmpdir(), "devcrew-stacks-"));
  try {
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
    const patch = execFileSync("git", ["diff", "--no-index", "--", "src/f1.js", "src/f1.js"], { cwd: repo, encoding: "utf8" });
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => stackProposals(repo, baseCommit, [{ name: "spec-1.json", patch }], { dir: stacks })),
    );
    assert.equal(new Set(all.map((s) => s.repoRoot)).size, 1, "one copy");
    for (const s of all) assert.equal(s.commit, baseCommit, "an empty patch adds nothing");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stacks, { recursive: true, force: true });
  }
});

test("a spec run on its own builds on its parent's earlier ready proposal, without running the parent again", async () => {
  // Asked for by Abdulrahman, 2026-11-22: re-run spec 2 of the WhatsApp plan without paying for spec 1 again.
  const repo = makeTarget();
  const stacks = mkdtempSync(path.join(tmpdir(), "devcrew-stacks-"));
  try {
    const { db } = fakeDb();
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
    const spec1Patch = "diff --git a/src/f1.js b/src/f1.js\n--- a/src/f1.js\n+++ b/src/f1.js\n@@ -1 +1 @@\n-module.exports = 1;\n+module.exports = 10;\n";
    const onTop: Spec = { ...specFor(2), goal: "Raise f1 again.", files: ["src/f1.js"], checks: [{ id: "f1-again", file: "src/f1.js", pattern: "= 100;", must: "match", why: "built on spec 1" }] };
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 }, (n) => (n === 2 ? { edits: [{ file: "src/f1.js", find: "= 10;", replace: "= 100;" }], handoff: "On top of spec 1." } : undefined));
    const lines: string[] = [];
    const result = await runPlanSpecs(
      {
        db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", log: (l) => lines.push(l),
        stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }),
        earlier: new Map([["spec-1.json", { patch: spec1Patch, proposalId: "shop-abc1234-2026-11-22T10-00-00-000Z" }]]),
      },
      [{ name: "spec-2.json", spec: onTop, after: ["spec-1.json"] }],
    );
    const only = result.items[0]!;
    assert.ok(only.state === "done", JSON.stringify(only));
    assert.equal(only.outcome.status, "ready", only.outcome.headline);
    assert.deepEqual(only.stackedOn, ["spec-1.json"]);
    assert.match(only.outcome.patch ?? "", /-module\.exports = 10;\n\+module\.exports = 100;/, "its change is on top of spec 1's earlier proposal");
    assert.ok(lines.includes("STACK spec-2.json: on spec-1.json (its earlier proposal shop-abc1234-2026-11-22T10-00-00-000Z)"), lines.join("\n"));
    assert.ok(!lines.some((l) => l.startsWith("START spec-1.json")), "spec 1 is not run again");

    // Without an earlier proposal it is skipped, and nothing is spent.
    const none = await runPlanSpecs(
      { db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }) },
      [{ name: "spec-2.json", spec: onTop, after: ["spec-1.json"] }],
    );
    assert.deepEqual(none.items.map((r) => [r.state, r.state === "skipped" ? r.reason : ""]), [["skipped", "it builds on spec-1.json, which is not in this run, and it has no ready proposal on this base to build on"]]);
    assert.equal(none.spentUsd, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stacks, { recursive: true, force: true });
  }
});

test("a spec built on an earlier proposal that was itself built on others stacks the whole chain, and saves its family tree (2026-11-23)", async () => {
  // The WhatsApp plan: spec 5 builds on spec 4's ready proposal, which was built on spec 3's.
  const repo = makeTarget();
  const stacks = mkdtempSync(path.join(tmpdir(), "devcrew-stacks-"));
  try {
    const { db } = fakeDb();
    const baseCommit = execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
    const change = (from: string, to: string) => `diff --git a/src/f1.js b/src/f1.js\n--- a/src/f1.js\n+++ b/src/f1.js\n@@ -1 +1 @@\n-module.exports = ${from};\n+module.exports = ${to};\n`;
    const spec3 = { spec: "spec-3.json", proposalId: "shop-aaaaaaa-2026-11-22T10-00-00-000Z", patch: change("1", "10") };
    const onTop: Spec = { ...specFor(5), goal: "Raise f1 a third time.", files: ["src/f1.js"], checks: [{ id: "f1-third", file: "src/f1.js", pattern: "= 1000;", must: "match", why: "built on spec 4" }] };
    const model = fakeModel({ implementer: 0.04, reviewer: 0.05 }, (n) => (n === 5 ? { edits: [{ file: "src/f1.js", find: "= 100;", replace: "= 1000;" }], handoff: "On top of spec 4." } : undefined));
    const lines: string[] = [];
    const saved: unknown[] = [];
    const earlier = new Map([
      ["spec-3.json", { patch: spec3.patch, proposalId: spec3.proposalId }],
      ["spec-4.json", { patch: change("10", "100"), proposalId: "shop-bbbbbbb-2026-11-22T11-00-00-000Z", chain: [spec3] }],
    ]);
    const result = await runPlanSpecs(
      {
        db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", log: (l) => lines.push(l),
        stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }),
        earlier,
        save: async (_item, _planned, _outcome, builtOn) => {
          saved.push(builtOn);
          return "shop-ccccccc-2026-11-23T10-00-00-000Z";
        },
      },
      [{ name: "spec-5.json", spec: onTop, after: ["spec-3.json", "spec-4.json"] }],
    );
    const only = result.items[0]!;
    assert.ok(only.state === "done", JSON.stringify(only));
    assert.equal(only.outcome.status, "ready", only.outcome.headline);
    assert.match(only.outcome.patch ?? "", /-module\.exports = 100;\n\+module\.exports = 1000;/, "on top of spec 3 and spec 4, each once");
    assert.ok(lines.some((l) => l === "STACK spec-5.json: on spec-3.json (its earlier proposal shop-aaaaaaa-2026-11-22T10-00-00-000Z), spec-4.json (its earlier proposal shop-bbbbbbb-2026-11-22T11-00-00-000Z)"), lines.join("\n"));
    const tree = [{ spec: "spec-3.json", proposalId: spec3.proposalId }, { spec: "spec-4.json", proposalId: "shop-bbbbbbb-2026-11-22T11-00-00-000Z" }];
    assert.deepEqual(saved, [tree], "its exact family tree, bottom first, goes to save");
    assert.deepEqual(only.builtOn, tree);

    // Two different proposals of the same spec under it cannot both be stacked: an error, not a guess.
    const clash = new Map(earlier);
    clash.set("spec-3.json", { patch: spec3.patch, proposalId: "shop-ddddddd-2026-11-22T12-00-00-000Z" });
    const twice = await runPlanSpecs(
      { db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }), earlier: clash },
      [{ name: "spec-5.json", spec: onTop, after: ["spec-3.json", "spec-4.json"] }],
    );
    assert.equal(twice.items[0]!.state, "error");
    assert.match(twice.items[0]!.state === "error" ? twice.items[0]!.error : "", /built on spec-3\.json twice, from the proposals shop-ddddddd-.* and shop-aaaaaaa-/);

    // A parent with no usable proposal says why it could not be built on.
    const none = await runPlanSpecs(
      { db, config: configWith(20), callModel: model.callModel, repoPath: repo, base: "main", stack: (patches) => stackProposals(repo, baseCommit, patches, { dir: stacks }), earlierMissing: new Map([["spec-4.json", "its chain, rebuilt, does not give exactly the files it was tested on"]]) },
      [{ name: "spec-5.json", spec: onTop, after: ["spec-4.json"] }],
    );
    assert.equal(none.items[0]!.state === "skipped" ? none.items[0]!.reason : "", "it builds on spec-4.json, which is not in this run, and its chain, rebuilt, does not give exactly the files it was tested on");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stacks, { recursive: true, force: true });
  }
});
