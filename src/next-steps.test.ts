// What to do next when a proposal is not ready (2026-12-03): plain rules over the run's own stop sentences.

import assert from "node:assert/strict";
import { test } from "node:test";
import { filesBeyondSpec, type NextStepContext, nextSteps } from "./next-steps.ts";

const ctx: NextStepContext = { owner: true, perChangeUsd: 3, implementerSteps: 100, monthLeftUsd: 13.1, monthUsd: 20, fixCan: true, fromPlan: "e70273d8873b" };
const proposal = (reason: string, handoff = "") => ({ status: "not ready", reasons: [reason], handoff, spec: { files: ["src/db.ts", "src/db.test.ts"] } });

test("the money ran out: raise the limit per change, then Fix it; a person is told to ask the owner", () => {
  const steps = nextSteps(proposal("stopped at the budget: the money for the implementer ran out before it could reply, so it wrote no handoff"), ctx);
  assert.deepEqual(steps.map((s) => s.say), [
    "It ran out of money: each change may spend $3.00, and the implementer gets half of it. Raise “Limit per change”, to $6.00 for a change this big.",
    "Then press Fix it: it carries on from where it stopped, and nothing done so far is paid for again.",
  ]);
  assert.deepEqual(steps.map((s) => s.action), [{ label: "Open Settings", href: "#/settings" }, { label: "Fix it", fix: true }]);
  const person = nextSteps(proposal("stopped at the budget: the implementer was told the money ran out, and its handoff says what is left"), { ...ctx, owner: false });
  assert.equal(person[1]!.say, "Only the owner of this screen can change limits: ask them.");
  assert.equal(person[0]!.action, undefined, "no Settings link for someone who cannot open it");
});

test("the month is nearly used: raise the monthly limit; the steps ran out: raise the implementer's steps", () => {
  const month = nextSteps(proposal("stopped at the budget: the money for the implementer ran out before it could reply, so it wrote no handoff"), { ...ctx, monthLeftUsd: 1.25 });
  assert.equal(month[0]!.say, "This month's money is nearly used: $1.25 left of $20.00. Raise the monthly limit.");
  const steps = nextSteps(proposal("stopped at the tool limit of 100 calls: its handoff says what is left"), ctx);
  assert.equal(steps[0]!.say, "It used all its steps: the implementer may read and edit 100 times in one round. Raise “Steps for the implementer”, to 150.");
  assert.equal(steps[1]!.action?.fix, true);
  assert.deepEqual(nextSteps(proposal("stopped at the tool limit of 100 calls: its handoff says what is left"), { ...ctx, fixCan: false }).length, 1, "no Fix it when it cannot run");
});

test("no change: the files it needs beyond the spec, another step first, the plan to change, and why Fix it would not help", () => {
  // The note from the online screen, 2026-12-03 (shortened).
  const note = "I made no changes. `src/indexer.ts` saves a project with `ON CONFLICT (name)`. A few other lookups (`logRun` in `src/db.ts`, and in `src/progress.ts`, `src/retrieve.ts`, `src/budget.ts`) would break. `copyFromGitHub` in `src/project-sources.ts` puts every copy in `/repos/<name>`. The other is to do step 4 before step 3 lifts the name rule.";
  assert.deepEqual(filesBeyondSpec(note, ["src/db.ts"]), ["src/indexer.ts", "src/progress.ts", "src/retrieve.ts", "src/budget.ts", "src/project-sources.ts"]);
  assert.deepEqual(filesBeyondSpec("Changed src/a.ts and web/x.js.", ["src/", "web/*.js"]), [], "a folder or a pattern in the spec allows them");
  const steps = nextSteps(proposal("the implementer proposed no change; its handoff says why", note), ctx);
  assert.deepEqual(steps.map((s) => s.say), [
    "The spec is too narrow: the implementer's note names files it may not change: src/indexer.ts, src/progress.ts, src/retrieve.ts, src/budget.ts, src/project-sources.ts.",
    "The note also says another step has to come first.",
    "On the plan, widen this spec with the files it needs, or run the step it needs first; then run it again.",
    "Fix it would stay inside the same files, so it would stop the same way.",
  ]);
  assert.deepEqual(steps[2]!.action, { label: "Open the plan", href: "#/implement/plan/e70273d8873b" });
  assert.ok(steps.every((s) => !s.action?.fix), "never Fix it for this");
  const single = nextSteps(proposal("the implementer proposed no change; its handoff says why", "Nothing to do here."), { ...ctx, fromPlan: undefined });
  assert.deepEqual(single.map((s) => s.action?.label ?? null), [null, "New change", null]);
});

test("built on a spec that is not ready: that one first; a ready proposal, or a stop it does not know, gets no steps", () => {
  const under = [{ spec: "spec-1", proposalId: "shop-a", status: "ready" }, { spec: "spec-2", proposalId: "shop b", status: "not ready" }];
  const steps = nextSteps({ ...proposal("stopped at the budget: …"), under }, ctx);
  assert.deepEqual(steps, [{ say: "It is built on spec-2, which is not ready. Make spec-2 ready first, then run this spec again on top of it.", action: { label: "Open spec-2's proposal", href: "#/proposal/shop%20b" } }]);
  assert.deepEqual(nextSteps({ ...proposal("stopped at the budget: …"), status: "ready" }, ctx), []);
  assert.deepEqual(nextSteps(proposal("the review raised 1 blocker"), ctx), [], "the page's three choices cover the rest");
});
