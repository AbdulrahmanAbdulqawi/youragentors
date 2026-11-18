// Runs a project's own tests on the base and on a proposal, in the sandbox,
// and judges the proposal (v3, decision D1, "what tests pass means"):
// - passed: the proposal's run exits 0;
// - already failing: the base fails too, and a JUnit or TRX report shows no
//   test failing on the proposal that passed on the base;
// - new failures: the reports name tests that fail only with the proposal;
// - failed: the proposal fails and the base passed, with no report to compare;
// - cannot judge: both fail and there is no report to compare;
// - timed out, flaky (failed, then passed when run again), or could not run.
// Only "passed" and "already failing" let a proposal be ready.

import type { ProjectTests } from "./project-tests.ts";
import { runInSandbox, type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";

export type TestVerdict = "passed" | "already failing" | "new failures" | "failed" | "cannot judge" | "timed out" | "flaky" | "could not run";

export interface TestRunSummary {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Test names that failed, from the reports; undefined when there was no report. */
  failing?: string[];
  /** Tests counted in the reports, when there were any. */
  total?: number;
  outputTail: string;
}

export interface TestOutcome {
  verdict: TestVerdict;
  /** Whether the verdict lets the proposal be ready. */
  ok: boolean;
  /** One line for a person. */
  summary: string;
  image: string;
  command: string[];
  base?: TestRunSummary;
  proposal?: TestRunSummary;
  /** Tests failing with the proposal that did not fail on the base. */
  newFailures: string[];
}

const xmlText = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The tests a JUnit or TRX report names, and which of them failed. Undefined when the text is neither. */
export function parseTestReport(xml: string): { total: number; failing: string[] } | undefined {
  if (/<UnitTestResult\b/.test(xml)) {
    const results = [...xml.matchAll(/<UnitTestResult\b([^>]*)>/g)].map((m) => m[1]!);
    const failing = results
      .filter((a) => /\boutcome="(Failed|Error|Timeout|Aborted)"/.test(a))
      .map((a) => xmlText(/\btestName="([^"]*)"/.exec(a)?.[1] ?? "?"));
    return { total: results.length, failing };
  }
  if (/<testcase\b/.test(xml)) {
    const cases = [...xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)];
    const failing = cases
      .filter((m) => /<(failure|error)\b/.test(m[3] ?? ""))
      .map((m) => {
        const name = xmlText(/\bname="([^"]*)"/.exec(m[1]!)?.[1] ?? "?");
        const cls = /\bclassname="([^"]*)"/.exec(m[1]!)?.[1];
        return cls ? `${xmlText(cls)}.${name}` : name;
      });
    return { total: cases.length, failing };
  }
  return undefined;
}

function summarise(result: SandboxResult): TestRunSummary {
  const parsed = Object.values(result.reports).map(parseTestReport).filter((r) => r !== undefined);
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    failing: parsed.length > 0 ? [...new Set(parsed.flatMap((r) => r.failing))].sort() : undefined,
    total: parsed.length > 0 ? parsed.reduce((n, r) => n + r.total, 0) : undefined,
    outputTail: result.outputTail.slice(-8000),
  };
}

const counts = (s: TestRunSummary) => (s.total !== undefined ? `${s.total - (s.failing?.length ?? 0)}/${s.total} passed` : `exit ${s.exitCode}`);

/** Judges a proposal from its run and the base's run. Pure. */
export function judge(base: TestRunSummary, proposal: TestRunSummary, rerunPassed?: boolean): Omit<TestOutcome, "image" | "command"> {
  const make = (verdict: TestVerdict, summary: string, newFailures: string[] = []) => ({
    verdict,
    ok: verdict === "passed" || verdict === "already failing",
    summary,
    base,
    proposal,
    newFailures,
  });
  if (proposal.timedOut) return make("timed out", "The project's tests did not finish in time with the proposal.");
  if (proposal.exitCode === 0) return make("passed", `The project's tests pass with the proposal (${counts(proposal)}).`);
  if (rerunPassed) return make("flaky", "The project's tests failed with the proposal, then passed when run again: a flaky test needs a person.");
  const baseFailed = base.exitCode !== 0;
  if (baseFailed && base.failing && proposal.failing) {
    const before = new Set(base.failing);
    const added = proposal.failing.filter((t) => !before.has(t));
    return added.length === 0
      ? make("already failing", `The tests that fail with the proposal already failed on the base (${base.failing.length}); nothing new fails.`)
      : make("new failures", `${added.length} test${added.length === 1 ? "" : "s"} fail only with the proposal: ${added.slice(0, 5).join(", ")}.`, added);
  }
  if (!baseFailed) {
    const added = proposal.failing ?? [];
    return make("failed", `The project's tests fail with the proposal and passed on the base (${counts(proposal)}).`, added);
  }
  return make("cannot judge", "The tests fail on the base too, and there is no test report to tell old failures from new ones.");
}

/**
 * Runs the tests on the base and on the proposal (side by side, on two
 * copies), and once more on the proposal when it fails, then judges. A
 * sandbox that cannot run (Docker or the image missing) gives "could not
 * run", which is not ready: the project asked to be tested.
 */
export async function runProjectTests(
  setup: ProjectTests,
  where: { repoRoot: string; baseCommit: string; patch: string },
  run: (request: SandboxRequest) => Promise<SandboxResult> = runInSandbox,
): Promise<TestOutcome> {
  const request = { repoRoot: where.repoRoot, commit: where.baseCommit, image: setup.image, command: setup.command };
  try {
    const [baseResult, proposalResult] = await Promise.all([run(request), run({ ...request, patch: where.patch })]);
    let rerunPassed: boolean | undefined;
    if (!proposalResult.passed && !proposalResult.timedOut) {
      rerunPassed = (await run({ ...request, patch: where.patch })).passed;
    }
    return { image: setup.image, command: setup.command, ...judge(summarise(baseResult), summarise(proposalResult), rerunPassed) };
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    return {
      verdict: "could not run",
      ok: false,
      summary: `The project's tests could not be run: ${error.message}`,
      image: setup.image,
      command: setup.command,
      newFailures: [],
    };
  }
}
