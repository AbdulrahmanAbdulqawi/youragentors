// The implement command: a spec in, a checked proposal out.
//
// Plan, run the implementer, build its accepted edits as a commit in a
// scratch repository, run the spec's contract checks, have the review crew
// review the proposed change, and log it all as one run. Suggest-only: the
// target repository is only read, and nothing is applied to it. The files
// to keep are returned as text for the CLI to write.

import type { CallModel } from "./agent.ts";
import { allowanceForRun, BudgetError, spentThisMonth } from "./budget.ts";
import type { Config } from "./config.ts";
import { requireCredentials } from "./config.ts";
import { type ContractResult, describeContract, runContract } from "./contract.ts";
import { type Db, logRun } from "./db.ts";
import { resolveCommit, resolveRepo } from "./diff.ts";
import { baseFileReader, type CheckedEdits } from "./edits.ts";
import type { Embedder } from "./embed.ts";
import {
  baseReadFileTool,
  fileList,
  IMPLEMENTER_TOOL_BYTES,
  type ImplementerResult,
  prepareImplementer,
  type PreparedImplementer,
  runImplementer,
} from "./implementer.ts";
import { priceFor } from "./pricing.ts";
import type { ProjectTests } from "./project-tests.ts";
import { ProposalError, withProposal } from "./proposal.ts";
import type { SandboxRequest, SandboxResult } from "./sandbox.ts";
import { runProjectTests, type TestOutcome } from "./test-run.ts";
import { indexSearchTool, type ReviewResult, reviewAsJson, runReview } from "./review.ts";
import type { Spec } from "./spec.ts";

/** The implementer's share of an implement run's allowance; the review gets the rest, up to its own cap. */
export const IMPLEMENTER_SHARE = 0.5;

export interface ImplementDeps {
  db: Db;
  config: Config;
  callModel: CallModel;
  /** Gives the implementer and the reviewers `search`; absent when the repository is not indexed. */
  index?: { repo: string; embed: Embedder };
  /** The project's test setup (v3): the tests then run on the base and the proposal, and "ready" needs them. */
  tests?: { setup: ProjectTests; run?: (request: SandboxRequest) => Promise<SandboxResult> };
}

export interface PlannedImplement {
  repoRoot: string;
  /** The base as given, and the commit it names. */
  base: string;
  baseCommit: string;
  /** What the whole run may spend: the implement cap, or what is left of the month if less. */
  allowanceUsd: number;
  /** The most the review of the proposal may spend. */
  reviewCapUsd: number;
  /** Whether the prompt offers `search`: runImplement must then be given the index. */
  searchAvailable: boolean;
  prepared: PreparedImplementer;
}

/**
 * Plans an implement run before any model call. Throws BudgetError when the
 * month is used up or the job does not fit the implementer's share, and
 * DiffError when the repository or the base is not what was asked for.
 */
export async function planImplement(
  deps: Pick<ImplementDeps, "db" | "config"> & { searchAvailable: boolean },
  repoPath: string,
  base: string,
  spec: Spec,
): Promise<PlannedImplement> {
  const { config } = deps;
  const repoRoot = await resolveRepo(repoPath);
  const baseCommit = await resolveCommit(repoRoot, base);
  const allowanceUsd = allowanceForRun(
    { maxUsdPerRun: config.budget.maxUsdPerImplement, maxUsdPerMonth: config.budget.maxUsdPerMonth },
    await spentThisMonth(deps.db),
  );
  const prepared = await prepareImplementer(spec, baseFileReader(repoRoot, baseCommit), {
    allowanceUsd: allowanceUsd * IMPLEMENTER_SHARE,
    price: priceFor(config.model).price,
    toolNames: deps.searchAvailable ? ["read_file", "search"] : ["read_file"],
    repoFiles: await fileList(repoRoot, baseCommit),
  });
  return {
    repoRoot,
    base,
    baseCommit,
    allowanceUsd,
    reviewCapUsd: Math.min(config.budget.maxUsdPerReview, allowanceUsd * (1 - IMPLEMENTER_SHARE)),
    searchAvailable: deps.searchAvailable,
    prepared,
  };
}

/** The plan in a few lines, for the terminal. */
export function describePlan(config: Config, planned: PlannedImplement): string {
  const { plan, files } = planned.prepared;
  const shown = files.filter((f) => f.shown).map((f) => f.path);
  return [
    `Implement: ${planned.repoRoot} at ${planned.base} (${planned.baseCommit.slice(0, 7)})`,
    `Files shown to the implementer: ${shown.length > 0 ? shown.join(", ") : "none"}` +
      (files.length > shown.length ? `; ${files.length - shown.length} more named, to read with tools` : ""),
    `Budget: allowance $${planned.allowanceUsd.toFixed(2)} (cap $${config.budget.maxUsdPerImplement.toFixed(2)}): ` +
      `implementer $${plan.allowanceUsd.toFixed(2)}, ${plan.toolCalls} tool calls, costs at most $${plan.worstCaseUsd.toFixed(2)}; ` +
      `review of the proposal up to $${planned.reviewCapUsd.toFixed(2)}. Model ${config.model}.`,
  ].join("\n");
}

export interface ImplementOutcome {
  status: "ready" | "not ready" | "failed";
  /** The first line of the result: "Ready for you to look at…", "Not ready: …" or "Failed: …". */
  headline: string;
  /** Why it is not ready, or why it failed. Empty when ready. */
  reasons: string[];
  implementer: ImplementerResult;
  edits?: CheckedEdits;
  contract?: ContractResult;
  review?: ReviewResult;
  /** The proposed change as a patch for the target, when one was built. */
  patch?: string;
  /** The project's own tests on the base and the proposal, when the project has a test setup and a change was built. */
  tests?: TestOutcome;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Runs a planned implement and logs it as one run of kind `implement`. */
export async function runImplement(deps: ImplementDeps, spec: Spec, planned: PlannedImplement): Promise<ImplementOutcome> {
  const { db, config, index } = deps;
  if (planned.searchAvailable !== (index !== undefined)) {
    throw new Error("runImplement needs the index exactly when the plan offered search: the prompt must match the tools.");
  }
  const started = Date.now();
  const credentials = requireCredentials(config);
  const readBase = baseFileReader(planned.repoRoot, planned.baseCommit);
  const { boundary } = planned.prepared;
  const tools = [baseReadFileTool(planned.repoRoot, planned.baseCommit, boundary)];
  if (index) tools.push(indexSearchTool(db, index, boundary, IMPLEMENTER_TOOL_BYTES));

  const implementer = await runImplementer(
    { callModel: deps.callModel, credentials, model: config.model, tools, readBase },
    spec,
    planned.prepared,
  );

  const reasons: string[] = [];
  let edits: CheckedEdits | undefined;
  let contract: ContractResult | undefined;
  let review: ReviewResult | undefined;
  let patch: string | undefined;
  let tests: TestOutcome | undefined;

  // From here on the implementer's money is spent. Whatever fails next is
  // logged with that cost before it is thrown, so the monthly cap counts it.
  try {
    if (!implementer.ok) {
      reasons.push(implementer.error);
    } else {
      const checked = implementer.edits;
      edits = checked;
      if (checked.files.size === 0) reasons.push("the implementer proposed no change; its handoff says why");
      if (checked.refused.length > 0) reasons.push(`${plural(checked.refused.length, "edit was", "edits were")} refused`);
      if (checked.files.size > 0) {
        try {
          const built = await withProposal(planned.repoRoot, planned.baseCommit, checked.files, async (proposal) => {
            const contract = await runContract(spec, checked.files, readBase);
            // The review may spend its cap, and never more than the run has left after the implementer.
            const reviewUsd = Math.min(planned.reviewCapUsd, planned.allowanceUsd - implementer.costUsd);
            try {
              if (reviewUsd <= 0) throw new BudgetError("the implementer used the whole allowance");
              const review = await runReview(
                {
                  db,
                  config: { ...config, budget: { ...config.budget, maxUsdPerReview: reviewUsd } },
                  callModel: deps.callModel,
                  index,
                  skipLog: true,
                },
                // Named for the person reading the review; the commits stay exact.
                { ...proposal.change, base: planned.base, head: "proposal (not applied)" },
              );
              return { patch: proposal.patch, contract, review };
            } catch (error) {
              if (!(error instanceof BudgetError)) throw error;
              reasons.push(`the proposal was not reviewed: ${error.message}`);
              return { patch: proposal.patch, contract, review: undefined };
            }
          });
          ({ patch, contract, review } = built);
        } catch (error) {
          if (!(error instanceof ProposalError)) throw error;
          reasons.push(error.message.replace(/\.$/, ""));
        }
        if (patch !== undefined && deps.tests) {
          tests = await runProjectTests(deps.tests.setup, { repoRoot: planned.repoRoot, baseCommit: planned.baseCommit, patch }, deps.tests.run);
          if (!tests.ok) reasons.push(tests.summary.replace(/^The /, "the ").replace(/\.$/, ""));
        }
        if (contract && !contract.passed) {
          const failed = contract.checks.filter((c) => !c.passed).length;
          reasons.push(`${failed} of ${contract.checks.length} code checks failed`);
        }
        if (review) {
          const blockers = review.synthesis.counts.blocker;
          if (blockers > 0) reasons.push(`the review raised ${plural(blockers, "blocker", "blockers")}`);
          const unfinished = review.reviewers.filter((r) => !r.ok).length;
          if (unfinished > 0) reasons.push(`${plural(unfinished, "reviewer", "reviewers")} did not finish`);
        }
      }
    }

  } catch (error) {
    await logRun(db, {
      kind: "implement",
      repo: index?.repo,
      durationMs: Date.now() - started,
      inputTokens: implementer.inputTokens,
      outputTokens: implementer.outputTokens,
      costUsd: implementer.costUsd,
      ok: false,
      detail: {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        repoRoot: planned.repoRoot,
        base: planned.base,
        baseCommit: planned.baseCommit,
        model: config.model,
        implementer: { toolCalls: implementer.toolCalls, costUsd: implementer.costUsd },
      },
    });
    throw error;
  }

  const status: ImplementOutcome["status"] = !implementer.ok ? "failed" : reasons.length === 0 ? "ready" : "not ready";
  const headline =
    status === "ready"
      ? `Ready for you to look at: ${plural(edits!.files.size, "file", "files")} changed, ` +
        `all ${contract!.checks.length} code checks passed, no blocker in the review` +
        (tests ? `, and the project's tests ${tests.verdict === "passed" ? "pass" : "show nothing new failing"}.` : ".")
      : status === "failed"
        ? `Failed: ${reasons.join("; ")}`
        : `Not ready: ${reasons.join("; ")}.`;

  const outcome: ImplementOutcome = {
    status,
    headline,
    reasons: status === "ready" ? [] : reasons,
    implementer,
    edits,
    contract,
    review,
    patch,
    tests,
    inputTokens: implementer.inputTokens + (review?.inputTokens ?? 0),
    outputTokens: implementer.outputTokens + (review?.outputTokens ?? 0),
    costUsd: implementer.costUsd + (review?.costUsd ?? 0),
    durationMs: Date.now() - started,
  };

  await logRun(db, {
    kind: "implement",
    repo: index?.repo,
    durationMs: outcome.durationMs,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    costUsd: outcome.costUsd,
    ok: status !== "failed",
    detail: resultJson(config, spec, planned, outcome),
  });
  return outcome;
}

/** Everything about the run, as JSON: the run log's detail and result.json. */
export function resultJson(config: Config, spec: Spec, planned: PlannedImplement, outcome: ImplementOutcome): Record<string, unknown> {
  const { implementer, edits, contract, review } = outcome;
  return {
    status: outcome.status,
    headline: outcome.headline,
    reasons: outcome.reasons,
    goal: spec.goal,
    repoRoot: planned.repoRoot,
    base: planned.base,
    baseCommit: planned.baseCommit,
    model: config.model,
    auth: config.auth.mode,
    plan: { allowanceUsd: planned.allowanceUsd, implementer: planned.prepared.plan, reviewCapUsd: planned.reviewCapUsd },
    implementer: {
      ok: implementer.ok,
      error: implementer.ok ? undefined : implementer.error,
      toolCalls: implementer.toolCalls,
      modelsUsed: implementer.modelsUsed,
      inputTokens: implementer.inputTokens,
      outputTokens: implementer.outputTokens,
      costUsd: implementer.costUsd,
      durationMs: implementer.durationMs,
    },
    edits: edits && {
      accepted: edits.accepted,
      refused: edits.refused,
      files: [...edits.files.keys()],
      created: [...edits.created],
    },
    contract,
    review: review && reviewAsJson(config, review),
    tests: outcome.tests ?? { verdict: "not run", summary: "This project has no test setup, so its tests were not run." },
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    costUsd: outcome.costUsd,
    durationMs: outcome.durationMs,
  };
}

/** The implementer's note, with what DevCrew refused from it, as Markdown. */
export function handoffMarkdown(outcome: ImplementOutcome): string {
  const lines = ["# Handoff from the implementer", ""];
  if (!outcome.edits) {
    lines.push("The implementer did not finish, so there is no handoff.", "", `Why: ${outcome.reasons.join("; ")}`);
    return `${lines.join("\n").trimEnd()}\n`;
  }
  lines.push(outcome.edits.handoff, "");
  if (outcome.edits.refused.length > 0) {
    lines.push("## Edits DevCrew refused", "", "These were not applied:", "");
    for (const r of outcome.edits.refused) lines.push(`- edit ${r.index + 1}, \`${r.file}\`: ${r.reason}`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The files of a proposal folder, by name: what the CLI writes to proposals/<name>/. */
export function proposalFiles(config: Config, spec: Spec, planned: PlannedImplement, outcome: ImplementOutcome): Record<string, string> {
  const files: Record<string, string> = {
    "spec.json": `${JSON.stringify(spec, null, 2)}\n`,
    "handoff.md": handoffMarkdown(outcome),
    "result.json": `${JSON.stringify(resultJson(config, spec, planned, outcome), null, 2)}\n`,
  };
  if (outcome.patch !== undefined) files["change.patch"] = outcome.patch;
  if (outcome.review) files["review.md"] = outcome.review.markdown;
  return files;
}

/** The result for the terminal: the headline first, then the contract and the refused edits. */
export function describeOutcome(outcome: ImplementOutcome): string {
  const lines = [outcome.headline];
  if (outcome.contract) lines.push("", describeContract(outcome.contract));
  if (outcome.tests) {
    const t = outcome.tests;
    lines.push("", `Tests (${t.command.join(" ")} in ${t.image}): ${t.verdict}. ${t.summary}`);
    if (t.base && t.proposal) {
      lines.push(`  base: exit ${t.base.exitCode} in ${(t.base.durationMs / 1000).toFixed(1)}s · proposal: exit ${t.proposal.exitCode} in ${(t.proposal.durationMs / 1000).toFixed(1)}s`);
    }
  }
  if (outcome.edits && outcome.edits.refused.length > 0) {
    lines.push("", "Refused edits:", ...outcome.edits.refused.map((r) => `  ${r.file}: ${r.reason}`));
  }
  return lines.join("\n");
}
