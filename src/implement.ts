// The implement command: a spec in, a checked proposal out.
//
// Plan, run the implementer, build its accepted edits as a commit in a
// scratch repository, run the spec's contract checks, the project's tests and
// the review crew on it, and, when what they found can be fixed in code, give
// it back to the implementer for up to two more rounds (v3, decision D3).
// Log it all as one run. Suggest-only: the
// target repository is only read, and nothing is applied to it. The files
// to keep are returned as text for the CLI to write.

import type { CallModel, ModelTool } from "./agent.ts";
import { allowanceForRun, BudgetError, spentThisMonth } from "./budget.ts";
import type { Config } from "./config.ts";
import { requireCredentials } from "./config.ts";
import { type ContractResult, describeContract, runContract } from "./contract.ts";
import { type Db, startRun, updateRun } from "./db.ts";
import type { CheckpointStore } from "./checkpoint.ts";
import { resolveCommit, resolveRepo } from "./diff.ts";
import { baseFileReader, type CheckedEdits, type MigrationRequest, type ReadBase } from "./edits.ts";
import { makeMigration } from "./migrations.ts";
import type { OnActivity } from "./activity.ts";
import { findTools } from "./find-tools.ts";
import type { Embedder } from "./embed.ts";
import {
  diffByFile,
  fileList,
  FEEDBACK_FINDINGS,
  FEEDBACK_FULL_FILE_BYTES,
  IMPLEMENTER_TOOL_BYTES,
  type ImplementerResult,
  prepareFeedbackRound,
  prepareImplementer,
  readingToolNames,
  type PreparedImplementer,
  type RoundFeedback,
  runImplementer,
} from "./implementer.ts";
import { priceFor } from "./pricing.ts";
import type { TestSuiteSetup } from "./project-tests.ts";
import { ProposalError, withProposal } from "./proposal.ts";
import { runInSandbox, type SandboxRequest, type SandboxResult } from "./sandbox.ts";
import { buildErrors, type LiveTests, MAX_BUILD_ERRORS } from "./test-progress.ts";
import { type BaseRunCache, runTestSuites, type TestOutcome } from "./test-run.ts";
import { indexSearchTool, type ReviewResult, reviewAsJson, runReview } from "./review.ts";
import type { Spec } from "./spec.ts";
import { type CrewWay, crewWay, wayText } from "./project-way.ts";

/** The implementer's share of an implement run's allowance; the review gets the rest, up to its own cap. */
export const IMPLEMENTER_SHARE = 0.5;

export interface ImplementDeps {
  db: Db;
  config: Config;
  callModel: CallModel;
  /** Gives the implementer and the reviewers `search`; absent when the repository is not indexed. */
  index?: { repo: string; embed: Embedder };
  /**
   * The project's test suites (v3; several since v5, E3): a person's setup, or the test boxes DevCrew built.
   * Each runs on the base and the proposal, and "ready" needs every one to pass or fail only where the base did.
   */
  tests?: { suites: TestSuiteSetup[]; run?: (request: SandboxRequest) => Promise<SandboxResult>; baseCache?: BaseRunCache };
  /** Fix rounds after the first; EXTRA_ROUNDS when absent, 0 for one round only. */
  extraRounds?: number;
  /** Told each stage and tool call in plain words, for the person watching (src/activity.ts). */
  onActivity?: OnActivity;
  /** Told what the run has spent so far, as it goes. */
  onSpent?: (usd: number) => void;
  /** Told the test step's state as it changes: each suite's runs, counts and failing tests (src/test-progress.ts). */
  onTests?: (live: LiveTests) => void;
  /**
   * Where the run saves its steps, and reads those of a run that was cut off, to carry on from (src/checkpoint.ts,
   * 2026-11-22). Without it nothing is saved and every run starts from the beginning.
   */
  checkpoint?: CheckpointStore;
  /**
   * A person asked to fix a finished run's proposal (the proposal page's "Fix it", 2026-11-23): its saved steps are
   * carried on although the run was done, with rounds up to `lastRound`, and `note`, the person's words, goes to every
   * round. `fresh` when the steps are the finished run's (not a cut-off fix run's own): spending then starts at zero
   * (what the first run spent is in its own row) and the first round is tried even when what was left looked like it
   * needed a person. Without saved steps for this spec and base it throws.
   */
  fix?: { lastRound: number; note?: string; fresh: boolean };
}

/** How often, at most, the implementer's spending is written to the run's row while it works. */
export const SPEND_WRITE_MS = 5000;

/** A change built in a copy, with its code checks and review: everything but its tests. */
export interface Built {
  edits: CheckedEdits;
  patch?: string;
  contract?: ContractResult;
  review?: ReviewResult;
  /** Why it is not ready before any test: it could not be built, or was not reviewed. */
  early: Reason[];
}

/**
 * An implement run's saved steps (src/checkpoint.ts). "reviewed": round `round`'s change was written, checked and
 * reviewed, and its tests had not finished; `kept` is then the proposal before that round. "tested": round `round` was
 * judged and `kept` is the proposal kept so far; `done` when no further round was to come.
 */
export interface ImplementCheckpoint {
  /** What it is for: carried on only for exactly this spec and base commit. */
  spec: string;
  baseCommit: string;
  spent: { inputTokens: number; outputTokens: number; costUsd: number };
  /** Round 1's implementer. */
  implementer: ImplementerResult;
  /** Every round finished so far. */
  rounds: RoundRecord[];
  stage: "reviewed" | "tested";
  round: number;
  kept?: Proposal;
  done?: boolean;
  reviewed?: { asked: string[]; result: ImplementerResult; implementerReasons: Reason[]; built: Built; costBefore: number };
}

/** A saved checkpoint, if it has the shape of one; anything else is ignored and the run starts afresh. */
function asCheckpoint(value: unknown): ImplementCheckpoint | undefined {
  const c = value as Partial<ImplementCheckpoint> | undefined;
  if (!c || typeof c !== "object" || typeof c.spec !== "string" || typeof c.baseCommit !== "string" || !c.implementer || !Array.isArray(c.rounds)) return undefined;
  if (typeof c.round !== "number" || !c.spent) return undefined;
  if (c.stage === "tested" && c.kept) return c as ImplementCheckpoint;
  if (c.stage === "reviewed" && c.reviewed && (c.round === 1 || c.kept)) return c as ImplementCheckpoint;
  return undefined;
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
  /** The project's way (W7): approved rules, how many fit in the prompt, and how many still wait; undefined when no project was named. */
  way?: { approved: number; shown: number; waiting: number };
}

/**
 * Plans an implement run before any model call. Throws BudgetError when the
 * month is used up or the job does not fit the implementer's share, and
 * DiffError when the repository or the base is not what was asked for.
 */
export async function planImplement(
  deps: Pick<ImplementDeps, "db" | "config"> & {
    searchAvailable: boolean;
    /** The project, whose approved rules the implementer is given (W7). */
    project?: string;
    /** The rules themselves, in place of the project's: for a fixture that is not indexed (the golden set). */
    way?: CrewWay;
  },
  repoPath: string,
  base: string,
  spec: Spec,
): Promise<PlannedImplement> {
  const { config } = deps;
  const crew = deps.way ?? (deps.project ? await crewWay(deps.db, deps.project) : undefined);
  const way = crew ? wayText(crew.rules, spec.files) : { text: "", shown: 0 };
  const repoRoot = await resolveRepo(repoPath);
  const baseCommit = await resolveCommit(repoRoot, base);
  const allowanceUsd = allowanceForRun(
    { maxUsdPerRun: config.budget.maxUsdPerImplement, maxUsdPerMonth: config.budget.maxUsdPerMonth },
    await spentThisMonth(deps.db),
  );
  const prepared = await prepareImplementer(spec, baseFileReader(repoRoot, baseCommit), {
    allowanceUsd: allowanceUsd * IMPLEMENTER_SHARE,
    price: priceFor(config.model).price,
    toolNames: readingToolNames(deps.searchAvailable),
    repoFiles: await fileList(repoRoot, baseCommit),
    way: way.text,
    // The Settings page's ceiling (2026-12-02); money still decides how many calls are made.
    maxToolCalls: config.limits.toolCalls.implementer,
  });
  return {
    repoRoot,
    base,
    baseCommit,
    allowanceUsd,
    reviewCapUsd: Math.min(config.budget.maxUsdPerReview, allowanceUsd * (1 - IMPLEMENTER_SHARE)),
    searchAvailable: deps.searchAvailable,
    prepared,
    ...(crew ? { way: { approved: crew.rules.length, shown: way.shown, waiting: crew.waiting } } : {}),
  };
}

/** What the plan says of the project's way (W7), or nothing when no project was named. */
export function describeWay(way: PlannedImplement["way"]): string | undefined {
  if (!way) return undefined;
  const waiting = way.waiting > 0 ? `; ${way.waiting} more wait for you on the project's page` : "";
  if (way.approved === 0) return `The project's way: no approved rules yet, so the implementer is told none${waiting}.`;
  const fit = way.shown < way.approved ? ` (${way.shown} fit in its prompt)` : "";
  return `The project's way: ${way.approved} approved rule${way.approved === 1 ? "" : "s"} given to the implementer${fit}${waiting}.`;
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
      `implementer $${plan.allowanceUsd.toFixed(2)}, up to ${plan.toolCalls} tool calls while that lasts; ` +
      `review of the proposal up to $${planned.reviewCapUsd.toFixed(2)}. Model ${config.model}.`,
    describeWay(planned.way),
  ].filter((line) => line !== undefined).join("\n");
}

/** What one round did: the first proposal, or a fix of DevCrew's own findings (v3, item 2.2). */
export interface RoundRecord {
  round: number;
  /** What the round was asked to fix; empty for round 1. */
  asked: string[];
  /** Files this round's edits touched. */
  changed: string[];
  /** The implementer's handoff for this round. */
  handoff: string;
  /** This round's own edits that DevCrew refused, each with why (2026-11-23; absent before). */
  refused?: Array<{ file: string; reason: string }>;
  /** The person's note, on a round they asked for (2026-11-23). */
  note?: string;
  /** The proposal's state after the round: "ready", "not ready" or "failed" (the implementer failed). */
  verdict: "ready" | "not ready" | "failed";
  /** Why it was not ready after the round. */
  reasons: string[];
  /** Problems the code could fix, left after the round. */
  issues: number;
  /** Whether the round's proposal is the one kept. */
  kept: boolean;
  /** Why the loop stopped after this round, on the last round only. */
  stopped?: string;
  implementer: { ok: boolean; error?: string; toolCalls: string[]; costUsd: number };
  /** The implementer's and the review's cost in this round. */
  costUsd: number;
  durationMs: number;
}

export interface ImplementOutcome {
  status: "ready" | "not ready" | "failed";
  /** The first line of the result: "Ready for you to look at…", "Not ready: …" or "Failed: …". */
  headline: string;
  /** Why it is not ready, or why it failed. Empty when ready. */
  reasons: string[];
  /** Round 1's implementer. */
  implementer: ImplementerResult;
  /** The edits of the kept proposal, every round's together; the handoff is round 1's. */
  edits?: CheckedEdits;
  contract?: ContractResult;
  review?: ReviewResult;
  /** The proposed change as a patch for the target, when one was built. */
  patch?: string;
  /** The project's own tests on the base and the proposal, when the project has a test setup and a change was built. */
  tests?: TestOutcome;
  /** Every round, in order. One round when the first was ready or could not be fixed by another. */
  rounds: RoundRecord[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

/** Rounds after the first that the implementer may get to fix DevCrew's findings (decision D3). */
export const EXTRA_ROUNDS = 2;
/** A nit is worth a round on its own at this confidence or more (decision D3). */
export const NIT_CONFIDENCE = 0.6;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type Reason = { text: string; fixable: boolean };

/** A proposal and what was found in it. */
export interface Proposal {
  edits?: CheckedEdits;
  patch?: string;
  contract?: ContractResult;
  review?: ReviewResult;
  tests?: TestOutcome;
  reasons: Reason[];
  failed: boolean;
  /** What dotnet ef said when the migration asked for could not be made (2026-11-23): given to the next round. */
  migrationError?: string;
}

const FIXABLE_TESTS = new Set(["failed", "new failures"]);

/** The end of a ready headline when some suites must be run by a person: names them, and says when none could run here. */
function runYourselfLine(tests: TestOutcome): string {
  const suites = tests.suites ?? [];
  const yours = suites.filter((s) => s.verdict === "run yourself").map((s) => s.suite);
  const names = yours.length > 0 ? yours.join(", ") : "the project's tests";
  return suites.length > yours.length
    ? `, and the project's tests pass where DevCrew can run them. Run these yourself before merging: ${names}.`
    : `. Nothing was tested here: DevCrew cannot run this project's tests. Run them yourself before merging: ${names}.`;
}

/** Problems the code could fix: failed checks, failing tests, blockers and should-fixes, and nits worth fixing. */
function fixableIssues(p: Proposal): number {
  const checks = p.contract?.checks.filter((c) => !c.passed).length ?? 0;
  const tests = p.tests && FIXABLE_TESTS.has(p.tests.verdict) ? Math.max(1, p.tests.newFailures.length) : 0;
  // A migration dotnet ef could not make is a problem a round can fix (2026-11-23).
  const migration = p.migrationError ? 1 : 0;
  return checks + tests + migration + reviewFindings(p, checks + tests + migration > 0).length;
}

/** The review issues a round is asked to fix. Nits count alongside another problem, or at NIT_CONFIDENCE. */
function reviewFindings(p: Proposal, otherProblem: boolean) {
  const issues = p.review?.synthesis.issues ?? [];
  const serious = issues.some((i) => i.severity !== "nit");
  return issues.filter((i) => i.severity !== "nit" || otherProblem || serious || i.confidence >= NIT_CONFIDENCE);
}

/** One line per problem, for the round's record and the handoff. */
function askedOf(p: Proposal): string[] {
  const checks = p.contract?.checks.filter((c) => !c.passed) ?? [];
  const tests = p.tests && FIXABLE_TESTS.has(p.tests.verdict) ? p.tests : undefined;
  return [
    ...checks.map((c) => `code check ${c.id} failed`),
    ...(p.migrationError && p.edits?.migration ? [`the migration ${p.edits.migration.name} could not be made`] : []),
    ...(tests ? [`the project's tests: ${tests.verdict}${tests.newFailures.length > 0 ? ` (${tests.newFailures.slice(0, 5).join(", ")})` : ""}`] : []),
    ...reviewFindings(p, checks.length > 0 || tests !== undefined)
      .slice(0, FEEDBACK_FINDINGS)
      .map((i) => `${i.severity} at ${i.file}:${i.line}: ${i.title}`),
  ];
}

export function feedbackOf(p: Proposal): RoundFeedback {
  const failedChecks = p.contract?.checks.filter((c) => !c.passed) ?? [];
  const tests = p.tests && FIXABLE_TESTS.has(p.tests.verdict) ? p.tests : undefined;
  // A big changed file is shown by its changed parts only, so the round's first turn stays within what it may spend.
  const parts = diffByFile(p.patch ?? "");
  const excerpts = new Map<string, string>();
  // The files dotnet ef made are named, not shown: they are long, and the implementer never edits them (2026-11-23).
  const made = new Set(p.edits!.generated ?? []);
  const current = new Map([...p.edits!.files].filter(([path]) => !made.has(path)));
  for (const [path, text] of current) {
    const part = parts.get(path);
    if (part !== undefined && Buffer.byteLength(text, "utf8") > FEEDBACK_FULL_FILE_BYTES) excerpts.set(path, part);
  }
  // Errors that stop the code building, from every suite that failed: until they are fixed, no test runs.
  const outputs = (tests?.suites ?? (tests ? [tests] : []))
    .filter((s) => FIXABLE_TESTS.has(s.verdict))
    .map((s) => s.proposal?.outputTail ?? "");
  const errors = [...new Set(outputs.flatMap((o) => buildErrors(o)))].slice(0, MAX_BUILD_ERRORS);
  return {
    current,
    ...(p.edits!.migration
      ? { migration: { name: p.edits!.migration.name, made: [...made], ...(p.migrationError ? { error: p.migrationError } : {}) } }
      : {}),
    ...(excerpts.size > 0 ? { excerpts } : {}),
    checks: failedChecks.map((c) => ({ id: c.id, file: c.file, must: c.must, pattern: c.pattern, why: c.why, reason: c.reason })),
    tests: tests && {
      verdict: tests.verdict,
      summary: tests.summary,
      failing: tests.newFailures,
      outputTail: tests.proposal?.outputTail ?? "",
      ...(errors.length > 0 ? { errors } : {}),
    },
    review: reviewFindings(p, failedChecks.length > 0 || tests !== undefined)
      .slice(0, FEEDBACK_FINDINGS)
      .map((i) => ({
        severity: i.severity,
        file: i.file,
        line: i.line,
        title: i.title,
        explanation: i.notes[0]?.explanation ?? "",
        suggestion: i.notes[0]?.suggestion ?? "",
      })),
  };
}

/**
 * Round 1's edits with a later round's on top: the later text wins, a file
 * stays "created" if it was, and a file outside the spec keeps its first reason.
 */
function mergeEdits(before: CheckedEdits, round: CheckedEdits): CheckedEdits {
  const files = new Map(before.files);
  for (const [p, text] of round.files) files.set(p, text);
  return {
    handoff: before.handoff,
    accepted: [...before.accepted, ...round.accepted],
    refused: [...before.refused, ...round.refused],
    files,
    created: new Set([...before.created, ...round.created]),
    unfinished: round.unfinished ?? before.unfinished,
    outside: [...before.outside, ...round.outside.filter((o) => !before.outside.some((b) => b.file === o.file))],
    // A later round's request replaces the earlier one; the files dotnet ef made stay until it makes them again.
    ...((round.migration ?? before.migration) ? { migration: round.migration ?? before.migration } : {}),
    ...(before.generated ? { generated: before.generated } : {}),
  };
}

/** The change without the files dotnet ef made: a file it changed goes back to the base, one it created goes. */
export function withoutGenerated(edits: CheckedEdits): CheckedEdits {
  const generated = new Set(edits.generated ?? []);
  if (generated.size === 0) return edits;
  const { generated: _made, ...rest } = edits;
  return {
    ...rest,
    files: new Map([...edits.files].filter(([path]) => !generated.has(path))),
    created: new Set([...edits.created].filter((path) => !generated.has(path))),
  };
}

/** What the implementer's call came to, in one line for the person watching. */
function implementerLine(result: ImplementerResult): string {
  if (!result.ok) return `The implementer failed: ${result.error}`;
  const n = result.edits.files.size;
  const changed = n === 0 ? "changed nothing" : `changed ${plural(n, "file", "files")}`;
  return result.edits.unfinished ? `The implementer stopped before it finished and ${changed}.` : `The implementer is done: it ${changed}.`;
}

/** Runs a planned implement, with up to EXTRA_ROUNDS fix rounds, and logs it as one run of kind `implement`. */
export async function runImplement(deps: ImplementDeps, spec: Spec, planned: PlannedImplement): Promise<ImplementOutcome> {
  const { db, config, index } = deps;
  if (planned.searchAvailable !== (index !== undefined)) {
    throw new Error("runImplement needs the index exactly when the plan offered search: the prompt must match the tools.");
  }
  const started = Date.now();
  const credentials = requireCredentials(config);
  const readBase = baseFileReader(planned.repoRoot, planned.baseCommit);
  const { boundary } = planned.prepared;
  // read_file, edit_file and create_file come with the implementer's edit session.
  const tools: ModelTool[] = findTools(planned.repoRoot, planned.baseCommit, boundary, IMPLEMENTER_TOOL_BYTES);
  if (index) tools.push(indexSearchTool(db, index, boundary, IMPLEMENTER_TOOL_BYTES));
  const spent = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  // Carrying on from a run that was cut off (2026-11-22): its saved steps, used only for exactly this spec and base.
  const specKey = JSON.stringify(spec);
  const saved = deps.checkpoint ? asCheckpoint(await deps.checkpoint.load()) : undefined;
  const carry = saved && saved.spec === specKey && saved.baseCommit === planned.baseCommit ? saved : undefined;
  // Fixing a finished run's proposal (2026-11-23): only from its saved steps, once its last round was tested (a cut-off
  // fix run carries on from wherever its own steps stopped).
  const { fix } = deps;
  if (fix && (!carry || (fix.fresh && carry.stage !== "tested"))) throw new Error("There are no saved steps for this proposal to fix it from.");
  // A finished run being fixed starts afresh on spending; a cut-off fix run carries on with what it had spent.
  const fresh = fix?.fresh === true;
  const extraRounds = fix ? fix.lastRound - 1 : (deps.extraRounds ?? EXTRA_ROUNDS);
  // What the cut-off run spent is already in the run log under its own row: this run's row counts only what it adds.
  const carried = carry && !fresh ? { ...carry.spent } : { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  if (carry && !fresh) Object.assign(spent, carry.spent);
  const own = () => ({
    inputTokens: spent.inputTokens - carried.inputTokens,
    outputTokens: spent.outputTokens - carried.outputTokens,
    costUsd: spent.costUsd - carried.costUsd,
  });
  // The run's row is written before the first model call and kept up to date as it spends, so a run that is cut off
  // still counts everything it spent towards the monthly cap (2026-11-22).
  const runId = await startRun(db, {
    kind: "implement",
    repo: index?.repo,
    detail: { repoRoot: planned.repoRoot, base: planned.base, baseCommit: planned.baseCommit, model: config.model, ...(carry ? { carriedOn: { round: carry.round, stage: carry.stage } } : {}) },
  });
  const progress = (extraUsd = 0) => {
    const o = own();
    return updateRun(db, runId, { durationMs: Date.now() - started, inputTokens: o.inputTokens, outputTokens: o.outputTokens, costUsd: o.costUsd + extraUsd });
  };
  const add = async (u: { inputTokens: number; outputTokens: number; costUsd: number }) => {
    spent.inputTokens += u.inputTokens;
    spent.outputTokens += u.outputTokens;
    spent.costUsd += u.costUsd;
    deps.onSpent?.(spent.costUsd);
    await progress();
  };
  const note = (text: string, stage = false, step?: string) => deps.onActivity?.(stage ? { text, stage, ...(step ? { step } : {}) } : { text });
  // The implementer's own calls: what it spends counts on top of what the run spent before it. Written to the run's row
  // at most every few seconds while it works, so even a call cut off half-way is counted.
  let written = 0;
  const watch = {
    onActivity: deps.onActivity,
    onSpent: (usd: number) => {
      deps.onSpent?.(spent.costUsd + usd);
      if (Date.now() - written < SPEND_WRITE_MS) return;
      written = Date.now();
      progress(usd).catch((error: unknown) => note(`Could not write what this run has spent so far: ${(error as Error).message}`));
    },
  };

  /** Builds the files as a proposal in a copy and checks it: the contract, and the review within what is left. */
  const build = async (edits: CheckedEdits): Promise<Built> => {
    const early: Reason[] = [];
    try {
      note("Putting the change in a copy of the project and running the code checks.", true, "check");
      const built = await withProposal(planned.repoRoot, planned.baseCommit, edits.files, async (proposal) => {
        const contract = await runContract(spec, edits.files, readBase);
        note(`Code checks: ${contract.checks.filter((c) => c.passed).length} of ${contract.checks.length} passed.`);
        // The review may spend its cap, and never more than the run has left.
        const reviewUsd = Math.min(planned.reviewCapUsd, planned.allowanceUsd - spent.costUsd);
        try {
          if (reviewUsd <= 0) throw new BudgetError("the implementer used the whole allowance");
          note("The three reviewers are reading the change.", true, "review");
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
          early.push({ text: `the proposal was not reviewed: ${error.message}`, fixable: false });
          return { patch: proposal.patch, contract, review: undefined };
        }
      });
      if (built.review) {
        await add(built.review);
        const c = built.review.synthesis.counts;
        note(`The review is done: ${c.blocker} must fix, ${c["should-fix"]} worth fixing, ${c.nit} minor.`);
      }
      return { edits, ...built, early };
    } catch (error) {
      if (!(error instanceof ProposalError)) throw error;
      early.push({ text: error.message.replace(/\.$/, ""), fixable: false });
      return { edits, early };
    }
  };

  /** Runs the project's tests on a built proposal and says what is left: the proposal, judged. */
  const finish = async (b: Built, implementerReasons: Reason[]): Promise<Proposal> => {
    const reasons: Reason[] = [...implementerReasons, ...b.early];
    const { edits, patch, contract, review } = b;
    let tests: TestOutcome | undefined;
    if (patch !== undefined && deps.tests && deps.tests.suites.length > 0) {
      const many = deps.tests.suites.length > 1;
      note(many ? `Running the project's own tests on the change: ${deps.tests.suites.length} suites, one after another.` : "Running the project's own tests on the change.", true, "tests");
      tests = await runTestSuites(
        deps.tests.suites,
        { repoRoot: planned.repoRoot, baseCommit: planned.baseCommit, patch },
        deps.tests.run,
        many ? (name, outcome) => note(`Tests in ${name}: ${outcome.verdict}.`) : undefined,
        deps.onTests,
        deps.tests.baseCache,
      );
      // One suite: how it went, as several suites say each of theirs (a lesson showed the step and never its result).
      if (!many) note(`The project's tests: ${tests.verdict}.`);
      // One reason per suite that is not passing, each fixable or not on its own.
      if (many) {
        for (const s of tests.suites!.filter((s) => !s.ok)) {
          reasons.push({ text: `the tests in ${s.suite}: ${s.summary.replace(/^The /, "the ").replace(/\.$/, "")}`, fixable: FIXABLE_TESTS.has(s.verdict) });
        }
      } else if (!tests.ok) {
        reasons.push({ text: tests.summary.replace(/^The /, "the ").replace(/\.$/, ""), fixable: FIXABLE_TESTS.has(tests.verdict) });
      }
    }
    if (contract && !contract.passed) {
      const failed = contract.checks.filter((c) => !c.passed).length;
      reasons.push({ text: `${failed} of ${contract.checks.length} code checks failed`, fixable: true });
    }
    if (review) {
      const blockers = review.synthesis.counts.blocker;
      if (blockers > 0) reasons.push({ text: `the review raised ${plural(blockers, "blocker", "blockers")}`, fixable: true });
      const unfinished = review.reviewers.filter((r) => !r.ok).length;
      if (unfinished > 0) reasons.push({ text: `${plural(unfinished, "reviewer", "reviewers")} did not finish`, fixable: false });
    }
    return { edits, patch, contract, review, tests, reasons, failed: false };
  };

  const rounds: RoundRecord[] = [];
  let implementer: ImplementerResult | undefined;
  let kept: Proposal = { reasons: [], failed: true };

  /** Saves the run's steps so far, to carry on from if it is cut off. A failure to save is said, never thrown. */
  const saveStep = async (step: Pick<ImplementCheckpoint, "stage" | "round"> & Partial<Pick<ImplementCheckpoint, "kept" | "reviewed" | "done">>) => {
    if (!deps.checkpoint || !implementer) return;
    try {
      await deps.checkpoint.save({ spec: specKey, baseCommit: planned.baseCommit, spent: { ...spent }, implementer, rounds, ...step } satisfies ImplementCheckpoint);
    } catch (error) {
      note(`Could not save this step to carry on from later: ${(error as Error).message}`);
    }
  };

  /** What an implementer's reply makes of the proposal so far: refused edits and an empty reply are not fixable. */
  const afterImplementer = async (
    result: ImplementerResult,
    before: CheckedEdits | undefined,
    round: { round: number; asked: string[]; costBefore: number },
  ): Promise<Proposal> => {
    if (!result.ok) return { edits: before, reasons: [{ text: result.error, fixable: false }], failed: true };
    const own = result.edits;
    const edits = before ? mergeEdits(before, own) : own;
    const implementerReasons: Reason[] = [];
    // Stopped before it finished (v4 item B5): what it made is still built and shown, but it is not ready.
    if (own.unfinished) implementerReasons.push({ text: own.unfinished, fixable: false });
    if (own.files.size === 0) implementerReasons.push({ text: "the implementer proposed no change; its handoff says why", fixable: false });
    if (own.refused.length > 0) implementerReasons.push({ text: `${plural(own.refused.length, "edit was", "edits were")} refused`, fixable: false });
    if (edits.files.size === 0) return { edits, reasons: implementerReasons, failed: false };
    // The migration the implementer asked for, made by dotnet ef (2026-11-23): again whenever the change moves on, as
    // the model it migrates may have changed. Without it the change is still built, and the reason says why.
    let migrationError: string | undefined;
    const wanted = own.migration ?? before?.migration;
    let withMigration = edits;
    if (wanted && (own.migration || own.files.size > 0)) {
      const made = await migrate(edits, wanted);
      if ("error" in made) {
        migrationError = made.error;
        withMigration = withoutGenerated(edits);
        implementerReasons.push({ text: `the migration ${wanted.name} could not be made: ${made.error.split("\n")[0]}`, fixable: made.fixable });
      } else {
        withMigration = made.edits;
      }
    }
    if (withMigration.files.size === 0) return { edits: withMigration, reasons: implementerReasons, failed: false };
    const built = await build(withMigration);
    // Written, checked and reviewed: saved before the tests, the longest step, so a cut-off run carries on from here.
    await saveStep({ stage: "reviewed", round: round.round, ...(round.round > 1 ? { kept } : {}), reviewed: { asked: round.asked, result, implementerReasons, built, costBefore: round.costBefore } });
    const judged = await finish(built, implementerReasons);
    return migrationError ? { ...judged, migrationError } : judged;
  };

  /**
   * Runs dotnet ef migrations add for `m` in the project's .NET test box, on the change without any files an earlier
   * migration made, and returns the change with the files dotnet ef wrote (2026-11-23). An error says whether another
   * round could fix it: not when there is no box to make it in.
   */
  const migrate = async (edits: CheckedEdits, m: MigrationRequest): Promise<{ edits: CheckedEdits } | { error: string; fixable: boolean }> => {
    const box = deps.tests?.suites.find((s) => s.dotnet && !s.unavailable && s.image);
    if (!box) {
      const why = deps.tests?.suites.find((s) => s.dotnet)?.unavailable;
      return { error: why ? `the .NET test box cannot be used: ${why}` : "this project has no .NET test box to make it in", fixable: false };
    }
    const plain = withoutGenerated(edits);
    if (plain.files.size === 0) return { error: "the change has nothing to migrate", fixable: true };
    note(`Making the database migration ${m.name} with dotnet ef in the .NET test box.`, true, "check");
    let patch: string;
    try {
      patch = await withProposal(planned.repoRoot, planned.baseCommit, plain.files, async (proposal) => proposal.patch);
    } catch (error) {
      if (!(error instanceof ProposalError)) throw error;
      return { error: error.message, fixable: true };
    }
    const made = await makeMigration(deps.tests?.run ?? runInSandbox, box, { repoRoot: planned.repoRoot, baseCommit: planned.baseCommit, patch }, m);
    if ("error" in made) {
      note(`The migration could not be made: ${made.error.split("\n")[0]}`);
      return { error: made.error, fixable: !/not in this test box|could not run dotnet ef/.test(made.error) };
    }
    const files = new Map(plain.files);
    const created = new Set(plain.created);
    // Line breaks as the project keeps its migrations: dotnet ef in the Linux box writes LF.
    let crlf = false;
    const texts = new Map<string, string>();
    for (const [path, text] of made.files) {
      const base = await readBase(path);
      if ("text" in base) {
        if (base.text.includes("\r\n")) crlf = true;
        texts.set(path, base.text.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text);
      } else {
        created.add(path);
        texts.set(path, text);
      }
    }
    for (const [path, text] of texts) files.set(path, crlf && created.has(path) ? text.replace(/\r?\n/g, "\r\n") : text);
    note(`The migration is made: dotnet ef wrote ${plural(made.files.size, "file", "files")}.`);
    return { edits: { ...plain, files, created, migration: m, generated: [...made.files.keys()] } };
  };

  const record = (round: number, asked: string[], result: ImplementerResult, p: Proposal, roundStarted: number, costBefore: number): RoundRecord => ({
    round,
    asked,
    changed: result.ok ? [...result.edits.files.keys()] : [],
    handoff: result.ok ? result.edits.handoff : "",
    refused: result.ok ? result.edits.refused.map((r) => ({ file: r.file, reason: r.reason })) : [],
    ...(round > 1 && fix?.note ? { note: fix.note } : {}),
    verdict: p.failed ? "failed" : p.reasons.length === 0 ? "ready" : "not ready",
    reasons: p.reasons.map((r) => r.text),
    issues: fixableIssues(p),
    kept: true,
    implementer: { ok: result.ok, error: result.ok ? undefined : result.error, toolCalls: result.toolCalls, costUsd: result.costUsd },
    costUsd: spent.costUsd - costBefore,
    durationMs: Date.now() - roundStarted,
  });

  /**
   * Records a round and decides which proposal is kept: round 1's always; a later round's only when it is ready, or
   * leaves fewer problems and nothing a person must see to (the earlier proposal wins a tie). True when the loop stops.
   */
  const settle = (round: number, asked: string[], result: ImplementerResult, next: Proposal, changed: boolean, roundStarted: number, costBefore: number): boolean => {
    const entry = record(round, asked, result, next, roundStarted, costBefore);
    rounds.push(entry);
    if (round === 1) {
      kept = next;
      return false;
    }
    const better = changed && (next.reasons.length === 0 || (next.reasons.every((r) => r.fixable) && fixableIssues(next) < fixableIssues(kept)));
    if (!better) {
      entry.kept = false;
      entry.stopped = !result.ok
        ? "the implementer failed in this round; the earlier proposal stands"
        : !changed
          ? "the implementer changed nothing in this round; the earlier proposal stands"
          : next.reasons.every((r) => r.fixable)
            ? "no progress: this round left as many problems; the earlier proposal stands"
            : "this round left a problem only a person can settle; the earlier proposal stands";
      return true;
    }
    for (const r of rounds.slice(0, -1)) r.kept = false;
    kept = next;
    return false;
  };

  // From the first call on, money is spent. Whatever fails next is written to the run's row with what was spent
  // before it is thrown, so the monthly cap counts it.
  try {
    let stop = false;
    let firstRound = 2;
    if (carry) {
      rounds.push(...carry.rounds);
      implementer = carry.implementer;
      if (carry.stage === "tested") {
        kept = carry.kept!;
        stop = carry.done === true && !fresh;
        firstRound = carry.round + 1;
        note(
          fresh
            ? `Fixing the proposal from its saved work: ${plural(carry.round, "round was", "rounds were")} done; up to ${plural(fix.lastRound - carry.round, "more round", "more rounds")} now.`
            : `Carrying on where the cut-off run stopped: round ${carry.round} was done and tested.`,
          true,
          "write",
        );
      } else {
        const r = carry.reviewed!;
        note(`Carrying on where the cut-off run stopped: round ${carry.round}'s change was written, checked and reviewed; now its tests.`, true, "write");
        if (carry.round > 1) kept = carry.kept!;
        const next = await finish(r.built, r.implementerReasons);
        stop = settle(carry.round, r.asked, r.result, next, true, Date.now(), r.costBefore);
        await saveStep({ stage: "tested", round: carry.round, kept, done: stop });
        firstRound = carry.round + 1;
      }
    } else {
      const roundStarted = Date.now();
      note("The implementer is reading the project and writing the change.", true, "write");
      implementer = await runImplementer(
        { callModel: deps.callModel, credentials, model: config.model, tools, readBase, ...watch },
        spec,
        planned.prepared,
      );
      await add(implementer);
      note(implementerLine(implementer));
      const next = await afterImplementer(implementer, undefined, { round: 1, asked: [], costBefore: 0 });
      stop = settle(1, [], implementer, next, true, roundStarted, 0);
      await saveStep({ stage: "tested", round: 1, kept, done: stop });
    }

    for (let round = firstRound; !stop; round++) {
      const last = rounds.at(-1)!;
      if (kept.failed || kept.reasons.length === 0) break;
      // A person who asked for a fix gets its first round even when what is left looked like it needed them.
      if (kept.reasons.some((r) => !r.fixable) && !(fresh && round === firstRound)) {
        last.stopped = "what is left needs a person, not another round";
        break;
      }
      if (round > 1 + extraRounds) {
        last.stopped = `all ${plural(1 + extraRounds, "round", "rounds")} used`;
        break;
      }
      // Planned against what is really left: the implementer may use half, the rest stays for the review.
      const left = planned.allowanceUsd - spent.costUsd;
      let prepared;
      try {
        prepared = prepareFeedbackRound(spec, planned.prepared, { ...feedbackOf(kept), ...(fix?.note ? { note: fix.note } : {}) }, {
          allowanceUsd: Math.min(planned.prepared.plan.allowanceUsd, left * IMPLEMENTER_SHARE),
          price: priceFor(config.model).price,
        });
      } catch (error) {
        if (!(error instanceof BudgetError)) throw error;
        last.stopped = `out of budget: $${left.toFixed(2)} left of the run's $${planned.allowanceUsd.toFixed(2)}`;
        break;
      }
      const roundStarted = Date.now();
      const costBefore = spent.costUsd;
      const asked = askedOf(kept);
      const current = kept.edits!;
      // The round's edits are checked against the proposal as it now stands, not the base.
      const readCurrent: ReadBase = async (p) => {
        const text = current.files.get(p);
        return text !== undefined ? { text } : readBase(p);
      };
      note(`Fix round ${round}: the implementer is fixing what was found.`, true, "fix");
      const result = await runImplementer({ callModel: deps.callModel, credentials, model: config.model, tools, readBase: readCurrent, ...watch }, spec, prepared);
      await add(result);
      note(implementerLine(result));
      const changed = result.ok && result.edits.files.size > 0;
      const next: Proposal = changed
        ? await afterImplementer(result, current, { round, asked, costBefore })
        : { ...kept, reasons: result.ok ? [{ text: "the implementer changed nothing in this round", fixable: false }] : [{ text: result.error, fixable: false }] };
      stop = settle(round, asked, result, next, changed, roundStarted, costBefore);
      await saveStep({ stage: "tested", round, kept, done: stop });
    }
  } catch (error) {
    const o = own();
    await updateRun(db, runId, {
      durationMs: Date.now() - started,
      inputTokens: o.inputTokens,
      outputTokens: o.outputTokens,
      costUsd: o.costUsd,
      ok: false,
      detail: {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        repoRoot: planned.repoRoot,
        base: planned.base,
        baseCommit: planned.baseCommit,
        model: config.model,
        implementer: implementer && { toolCalls: implementer.toolCalls, costUsd: implementer.costUsd },
        rounds: rounds.length,
      },
    });
    throw error;
  }

  if (!implementer) throw new Error("runImplement ended without an implementer result");

  const reasons = kept.reasons.map((r) => r.text);
  const status: ImplementOutcome["status"] = kept.failed ? "failed" : reasons.length === 0 ? "ready" : "not ready";
  const keptRound = rounds.filter((r) => r.kept).at(-1)!.round;
  const after = rounds.length > 1 ? ` after ${plural(rounds.length, "round", "rounds")}` : "";
  const { edits, contract, review, patch, tests } = kept;
  const headline =
    status === "ready"
      ? `Ready for you to look at${after}: ${plural(edits!.files.size, "file", "files")} changed, ` +
        `all ${contract!.checks.length} code checks passed, no blocker in the review` +
        (tests
          ? tests.verdict === "run yourself"
            ? // Ready, but never silently: the suites DevCrew cannot run are named in the first line, for a person to run.
              runYourselfLine(tests)
            : `, and the project's tests ${tests.verdict === "passed" ? "pass" : "show nothing new failing"}.`
          : // Without tests, nothing was built or run: say so, so "ready" is not read as "works".
            ". Nothing was built or run: this project has no tests DevCrew can run.")
      : status === "failed"
        ? `Failed: ${reasons.join("; ")}`
        : `Not ready${after}${keptRound < rounds.length ? ` (round ${keptRound}'s proposal kept)` : ""}: ${reasons.join("; ")}.`;
  // Files outside the spec (decision D10): said in the headline, so no one opens a pull request without seeing them.
  const outside = edits?.outside.length ?? 0;
  const headlineWithOutside =
    outside > 0 && status !== "failed"
      ? `${headline} ${plural(outside, "file is", "files are")} outside the spec and need${outside === 1 ? "s" : ""} your OK before a pull request.`
      : headline;

  const outcome: ImplementOutcome = {
    status,
    headline: headlineWithOutside,
    reasons: status === "ready" ? [] : reasons,
    implementer,
    edits,
    contract,
    review,
    patch,
    tests,
    rounds,
    ...spent,
    durationMs: Date.now() - started,
  };

  // The run's row, finished: what this run spent (not what a cut-off run before it did), and how it went.
  const o = own();
  await updateRun(db, runId, {
    durationMs: Date.now() - started,
    inputTokens: o.inputTokens,
    outputTokens: o.outputTokens,
    costUsd: o.costUsd,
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
      outside: edits.outside,
      unfinished: edits.unfinished,
      // The migration asked for, and the files dotnet ef wrote for it (2026-11-23).
      migration: edits.migration,
      generated: edits.generated,
    },
    contract,
    review: review && reviewAsJson(config, review),
    tests: outcome.tests ?? { verdict: "not run", summary: "This project has no test setup, so its tests were not run." },
    rounds: outcome.rounds,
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
  if (outcome.edits.unfinished) {
    lines.push("## Not finished", "", `The implementer did not finish: ${outcome.edits.unfinished}.`, "");
  }
  if (outcome.edits.outside.length > 0) {
    lines.push("## Files outside the spec", "", "The spec did not name these. The implementer changed them anyway, saying why; a person must accept them before this change becomes a pull request.", "");
    for (const o of outcome.edits.outside) lines.push(`- \`${o.file}\`: ${o.why}`);
    lines.push("");
  }
  if (outcome.edits.refused.length > 0) {
    lines.push("## Edits DevCrew refused", "", "These were not applied:", "");
    for (const r of outcome.edits.refused) lines.push(`- edit ${r.index + 1}, \`${r.file}\`: ${r.reason}`);
    lines.push("");
  }
  if (outcome.rounds.length > 1) {
    lines.push("## Rounds", "", "DevCrew checked each proposal and gave what it found back to the implementer to fix.", "");
    for (const r of outcome.rounds) {
      lines.push(`### Round ${r.round}${r.kept ? " (the proposal you see)" : ""}`, "");
      if (r.asked.length > 0) lines.push("Asked to fix:", "", ...r.asked.map((a) => `- ${a}`), "");
      lines.push(`Changed: ${r.changed.length > 0 ? r.changed.map((f) => `\`${f}\``).join(", ") : "nothing"}.`);
      if (r.round > 1 && r.handoff) lines.push("", `The implementer said: ${r.handoff}`);
      lines.push("", `Left after it: ${r.verdict === "ready" ? "nothing, it was ready" : r.reasons.join("; ")}.`);
      lines.push(`Cost $${r.costUsd.toFixed(4)}, ${(r.durationMs / 1000).toFixed(1)}s.`);
      if (r.stopped) lines.push("", `Stopped: ${r.stopped}.`);
      lines.push("");
    }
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
    // Several suites (v5, E3): one block each; one suite reads as before.
    for (const s of t.suites && t.suites.length > 1 ? t.suites : [{ ...t, suite: "" }]) {
      lines.push("", `Tests${s.suite ? ` in ${s.suite}` : ""} (${s.command.join(" ")} in ${s.image}): ${s.verdict}. ${s.summary}`);
      if (s.base && s.proposal) {
        lines.push(`  base: exit ${s.base.exitCode} in ${(s.base.durationMs / 1000).toFixed(1)}s · proposal: exit ${s.proposal.exitCode} in ${(s.proposal.durationMs / 1000).toFixed(1)}s`);
      }
    }
  }
  if (outcome.rounds.length > 1) {
    lines.push("", "Rounds:");
    for (const r of outcome.rounds) {
      lines.push(
        `  ${r.round}: ${r.verdict}${r.kept ? " (kept)" : ""}, ${plural(r.issues, "problem", "problems")} left, $${r.costUsd.toFixed(4)}` +
          (r.stopped ? `; stopped: ${r.stopped}` : ""),
      );
    }
  }
  if (outcome.edits && outcome.edits.outside.length > 0) {
    lines.push("", "Outside the spec, waiting for a person to accept them:", ...outcome.edits.outside.map((o) => `  ${o.file}: ${o.why}`));
  }
  if (outcome.edits && outcome.edits.refused.length > 0) {
    lines.push("", "Refused edits:", ...outcome.edits.refused.map((r) => `  ${r.file}: ${r.reason}`));
  }
  return lines.join("\n");
}
