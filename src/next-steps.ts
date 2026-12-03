// What to do next when a proposal is not ready (asked for by Abdulrahman, 2026-12-03: "what if the user doesn't know
// what to do?"). Plain code, no model and no cost: it reads the run's own stop sentences (src/implementer.ts,
// src/implement.ts), the implementer's last note, the spec's files and the specs it is built on, and says in a few
// steps what a person can do, each with the button that does it. Anything it does not recognise gets no steps: the
// page's three choices (AI suggests the fix, Fix it, I'll do it myself) are there for those.

import { allowsFile } from "./spec.ts";

/** One step for the person: what to do and why, with the place that does it. */
export interface NextStep {
  say: string;
  /** A link on the screen (`#/settings`, a proposal, the plan), or `fix`: the page's own Fix it. */
  action?: { label: string; href?: string; fix?: true };
}

/** What the steps are worked out from: the proposal as its page sees it. */
export interface NextStepProposal {
  status: string;
  reasons: string[];
  handoff: string;
  rounds?: { reasons?: string[]; handoff?: string }[];
  spec?: { files?: string[] };
  /** The proposals it is built on, bottom first, with how each came out. */
  under?: { spec: string; proposalId: string; status: string }[];
}

export interface NextStepContext {
  /** Only the owner of the screen can change its limits (the Settings page is the owner's). */
  owner: boolean;
  perChangeUsd: number;
  implementerSteps: number;
  /** This month's money left, for whoever ran it: the screen's month for the owner, the person's own for a person. */
  monthLeftUsd: number;
  monthUsd: number;
  /** Whether the page's Fix it can carry this run on. */
  fixCan: boolean;
  /** The plan it was run from, when it was. */
  fromPlan?: string;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/** Paths a note names: a/b.ts, web/app.js, Shop.Api/Program.cs. */
const PATH = /(?:^|[\s`'"(])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,6})(?=$|[\s`'"),.:;])/g;

/** The files the implementer's note names that the spec does not let it change, in the order named. */
export function filesBeyondSpec(note: string, allowed: readonly string[]): string[] {
  const named = [...note.matchAll(PATH)].map((m) => m[1]!);
  return [...new Set(named)].filter((file) => !allowsFile(allowed, file));
}

/** The steps for a proposal that is not ready; none for a ready one, or for a stop these rules do not know. */
export function nextSteps(p: NextStepProposal, ctx: NextStepContext): NextStep[] {
  if (p.status === "ready") return [];
  const reasons = [...p.reasons, ...(p.rounds ?? []).flatMap((r) => r.reasons ?? [])];
  const said = (pattern: RegExp) => reasons.some((r) => pattern.test(r));
  const settings = (what: string): NextStep[] =>
    ctx.owner
      ? [{ say: what, action: { label: "Open Settings", href: "#/settings" } }]
      : [{ say: what }, { say: "Only the owner of this screen can change limits: ask them." }];
  const fixIt: NextStep[] = ctx.fixCan
    ? [{ say: "Then press Fix it: it carries on from where it stopped, and nothing done so far is paid for again.", action: { label: "Fix it", fix: true } }]
    : [];

  // Built on a spec that is not ready: that one comes first.
  const notReady = (p.under ?? []).find((u) => u.status !== "ready");
  if (notReady) {
    const name = notReady.spec.replace(/\.json$/, "");
    return [{ say: `It is built on ${name}, which is not ready. Make ${name} ready first, then run this spec again on top of it.`, action: { label: `Open ${name}'s proposal`, href: `#/proposal/${encodeURIComponent(notReady.proposalId)}` } }];
  }

  // The money ran out: the month's, or the change's.
  if (said(/^stopped at the budget/)) {
    if (ctx.monthLeftUsd < ctx.perChangeUsd) {
      return [...settings(`This month's money is nearly used: ${usd(Math.max(0, ctx.monthLeftUsd))} left of ${usd(ctx.monthUsd)}. Raise the monthly limit.`), ...fixIt];
    }
    const more = Math.min(30, Math.ceil(ctx.perChangeUsd * 2));
    return [...settings(`It ran out of money: each change may spend ${usd(ctx.perChangeUsd)}, and the implementer gets half of it. Raise “Limit per change”, to ${usd(more)} for a change this big.`), ...fixIt];
  }

  // The steps ran out.
  if (said(/^stopped at the tool limit/)) {
    const more = Math.min(300, Math.ceil((ctx.implementerSteps * 1.5) / 10) * 10);
    return [...settings(`It used all its steps: the implementer may read and edit ${ctx.implementerSteps} times in one round. Raise “Steps for the implementer”, to ${more}.`), ...fixIt];
  }

  // No change at all: what it needs is outside the spec, or another step must come first. Fix it stays inside the same
  // files, so it would stop the same way: the spec or the order changes instead.
  if (said(/proposed no change/)) {
    const note = [p.handoff, ...(p.rounds ?? []).map((r) => r.handoff ?? "")].join("\n");
    const beyond = filesBeyondSpec(note, p.spec?.files ?? []);
    const order = /\b(?:step|spec)\s*\d+\b[^.\n]*\b(?:before|first|merged|order)\b|\b(?:before|first)\b[^.\n]*\b(?:step|spec)\s*\d+\b/i.test(note);
    const steps: NextStep[] = [];
    if (beyond.length > 0) {
      const shown = beyond.slice(0, 8).join(", ") + (beyond.length > 8 ? ", …" : "");
      steps.push({ say: `The spec is too narrow: the implementer's note names files it may not change: ${shown}.` });
    }
    if (order) steps.push({ say: "The note also says another step has to come first." });
    if (steps.length === 0) steps.push({ say: "The implementer's note below says why it changed nothing." });
    steps.push(
      ctx.fromPlan
        ? { say: "On the plan, widen this spec with the files it needs, or run the step it needs first; then run it again.", action: { label: "Open the plan", href: `#/implement/plan/${ctx.fromPlan}` } }
        : { say: "Ask for the change again with the files it needs allowed, or split it into steps that can each work alone.", action: { label: "New change", href: "#/implement/new" } },
      { say: "Fix it would stay inside the same files, so it would stop the same way." },
    );
    return steps;
  }
  return [];
}
