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

import { createHash } from "node:crypto";
import type { ProjectTests, TestSuiteSetup } from "./project-tests.ts";
import { type DatabaseRequest, type PackagesMount, runInSandbox, type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";
import {
  buildErrors,
  countsFromOutput,
  failuresFromOutput,
  followOutput,
  type LiveRun,
  type LiveSuite,
  type LiveTests,
  MAX_FAILURES,
  reportDetails,
  type TestCounts,
  type TestFailure,
} from "./test-progress.ts";

export type TestVerdict =
  | "passed"
  | "already failing"
  | "new failures"
  | "failed"
  | "cannot judge"
  | "timed out"
  | "flaky"
  | "could not run"
  /** A suite that can never run in a test box: a person must run it. Lets a proposal be ready, with a warning. */
  | "run yourself"
  /** The change touches no file that can affect the suite, so it was not run (2026-11-22). Lets a proposal be ready. */
  | "not affected";

export interface TestRunSummary {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Test names that failed, from the reports; undefined when there was no report. */
  failing?: string[];
  /** Tests counted in the reports, when there were any. */
  total?: number;
  outputTail: string;
  /** For the person: passed, failed, skipped, from the reports or else the output. */
  counts?: TestCounts;
  /** For the person: each failing test with the start of its error (at most MAX_FAILURES). */
  failures?: TestFailure[];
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
  /** Every suite's own outcome, when the project has several (v5, E3). The fields above are the combination. */
  suites?: SuiteOutcome[];
}

export interface SuiteOutcome extends Omit<TestOutcome, "suites"> {
  /** The suite's name for a person. */
  suite: string;
}

/**
 * Where the old code's results are kept, so the same commit in the same box is not tested twice (2026-11-22). The key
 * names everything the run depends on (baseRunKey); a run that did not finish is never kept.
 */
export interface BaseRunCache {
  get(key: string): Promise<TestRunSummary | undefined>;
  set(key: string, summary: TestRunSummary): Promise<void>;
}

/** What an old-code run depends on: the commit and everything about the box. Same key, same result. */
export function baseRunKey(request: Pick<SandboxRequest, "commit" | "image" | "command"> & { script?: string; database?: DatabaseRequest; packages?: PackagesMount }): string {
  const what = JSON.stringify([request.commit, request.image, request.command, request.script ?? null, request.database ?? null, request.packages ?? null]);
  return createHash("sha256").update(what).digest("hex");
}

/** The files a patch changes: both sides of each `diff --git` header, so a rename counts where it went and came from. */
export function changedFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    files.add(m[1]!);
    files.add(m[2]!);
  }
  return [...files];
}

/**
 * Whether a change can affect a suite (2026-11-22: test only what a change can touch). A separate app in its own folder
 * (scope.own) is affected by its own files and the project's top-level files; any other suite by every file outside the
 * separate apps' folders. A suite with no scope, or a change whose files cannot be read, is always run: when in doubt,
 * test. Pure.
 */
export function suiteAffected(suite: Pick<TestSuiteSetup, "scope">, all: readonly Pick<TestSuiteSetup, "scope">[], files: readonly string[]): boolean {
  if (!suite.scope || files.length === 0) return true;
  const inside = (file: string, folder: string) => folder === "." || file === folder || file.startsWith(`${folder}/`);
  const atTop = (file: string) => !file.includes("/");
  if (suite.scope.own) return files.some((f) => atTop(f) || inside(f, suite.scope!.folder));
  const apps = all.filter((s) => s.scope?.own && s.scope.folder !== ".").map((s) => s.scope!.folder);
  return files.some((f) => !apps.some((folder) => inside(f, folder)));
}

const xmlText = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * Dart's JSON reporter (flutter test --file-reporter json:…): one event per line. A test is named by its file and
 * its name; a file that cannot even load counts as one failing test. Undefined when the text is not that format.
 */
function parseDartJson(text: string): { total: number; failing: string[] } | undefined {
  if (!/"type"\s*:\s*"testStart"/.test(text)) return undefined;
  const files = new Map<number, string>();
  const tests = new Map<number, { name: string; hidden: boolean }>();
  const failing = new Set<string>();
  let total = 0;
  for (const line of text.split("\n")) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "suite") {
      const suite = event.suite as { id?: number; path?: string } | undefined;
      if (typeof suite?.id === "number") files.set(suite.id, String(suite.path ?? "?").replace(/^\/work\//, ""));
    } else if (event.type === "testStart") {
      const test = event.test as { id?: number; name?: string; suiteID?: number } | undefined;
      if (typeof test?.id !== "number") continue;
      const file = files.get(test.suiteID ?? -1) ?? "?";
      tests.set(test.id, { name: `${file}: ${String(test.name ?? "?")}`, hidden: /^loading /.test(String(test.name ?? "")) });
    } else if (event.type === "testDone") {
      const test = tests.get(Number(event.testID));
      if (!test || event.skipped === true) continue;
      const failed = event.result !== "success";
      // Loading a file is a hidden step of its own: counted only when the file could not load.
      if (test.hidden && !failed) continue;
      total++;
      if (failed) failing.add(test.name);
    }
  }
  return { total, failing: [...failing] };
}

/** The tests a JUnit, TRX or Dart JSON report names, and which of them failed. Undefined when the text is none of them. */
export function parseTestReport(xml: string): { total: number; failing: string[] } | undefined {
  const dart = parseDartJson(xml);
  if (dart) return dart;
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
  // What the person sees: the reports' counts and messages; without a report, what the tool printed.
  const details = Object.values(result.reports).map(reportDetails).filter((r) => r !== undefined);
  const counts: TestCounts =
    details.length > 0
      ? {
          passed: details.reduce((n, d) => n + d.passed, 0),
          failed: details.reduce((n, d) => n + d.failed, 0),
          skipped: details.reduce((n, d) => n + d.skipped, 0),
          total: details.reduce((n, d) => n + d.passed + d.failed + d.skipped, 0),
        }
      : countsFromOutput(result.outputTail);
  const failures = details.length > 0 ? details.flatMap((d) => d.failures).slice(0, MAX_FAILURES) : failuresFromOutput(result.outputTail);
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    failing: parsed.length > 0 ? [...new Set(parsed.flatMap((r) => r.failing))].sort() : undefined,
    total: parsed.length > 0 ? parsed.reduce((n, r) => n + r.total, 0) : undefined,
    outputTail: result.outputTail.slice(-8000),
    ...(Object.keys(counts).length > 0 ? { counts } : {}),
    ...(failures.length > 0 ? { failures } : {}),
  };
}

/** More than this share of tests failing on the base means the suite does not really run: nothing can be judged. */
export const BROKEN_SHARE = 0.5;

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
  // When most tests already fail on the base, the tests are not really running (a database they start themselves,
  // a service the box does not have): which test a broken setup is blamed on changes from run to run, so names that
  // differ say nothing about the change. Not the implementer's to fix: a person must look at the test setup.
  if (baseFailed && base.failing && base.total && base.failing.length / base.total > BROKEN_SHARE) {
    return make(
      "cannot judge",
      `${base.failing.length} of ${base.total} tests already fail without the change, so the tests do not really run in the test box ` +
        "(often a database or service they start themselves). Old failures cannot be told from new ones; a person must look at the test setup.",
    );
  }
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
  live?: { suite: LiveSuite; changed: () => void },
  baseCache?: BaseRunCache,
): Promise<TestOutcome> {
  // A test box gets its run script with each run; a person's own setup has none.
  const { script, database, packages } = setup as { script?: string; database?: DatabaseRequest; packages?: PackagesMount };
  /** Runs once, and for the person watching keeps the run's state: waiting, running (counts as they come), done. */
  const watched = async (request: SandboxRequest, which: LiveRun["which"]): Promise<SandboxResult> => {
    if (!live) return run(request);
    const entry: LiveRun = { which, state: "waiting", counts: {}, failures: [], lastLine: "" };
    live.suite.runs.push(entry);
    live.changed();
    const done = (fields: Partial<LiveRun>) => {
      Object.assign(entry, { state: "done", endedAt: new Date().toISOString(), ...fields });
      live.changed();
    };
    try {
      const result = await run({
        ...request,
        onStart: () => {
          Object.assign(entry, { state: "running", startedAt: new Date().toISOString() });
          live.suite.state = "running";
          live.changed();
        },
        onOutput: followOutput(entry, live.changed),
      });
      const summary = summarise(result);
      done({
        counts: summary.counts ?? entry.counts,
        failures: summary.failures ?? entry.failures,
        result: summary.timedOut ? "timed out" : summary.exitCode === 0 ? "passed" : "failed",
      });
      return result;
    } catch (error) {
      done({ lastLine: (error as Error).message.slice(0, 200) });
      throw error;
    }
  };
  const request = {
    repoRoot: where.repoRoot,
    commit: where.baseCommit,
    image: setup.image,
    command: setup.command,
    ...(script !== undefined ? { script } : {}),
    // Its tests' throwaway database (v5, E4): each run, base and proposal, gets its own.
    ...(database ? { database } : {}),
    // A Node box's packages where the project expects them (its own node_modules), read-only.
    ...(packages ? { packages } : {}),
  };
  let outcome: TestOutcome;
  try {
    // The old code's result, kept from an earlier run of this commit in this box: then only the change is run.
    const key = baseRunKey(request);
    const kept = await baseCache?.get(key);
    if (kept && live) {
      live.suite.runs.push({ which: "old code", state: "done", reused: true, counts: kept.counts ?? {}, failures: kept.failures ?? [], lastLine: "",
        result: kept.timedOut ? "timed out" : kept.exitCode === 0 ? "passed" : "failed" });
      live.changed();
    }
    const [baseSummary, proposalResult] = await Promise.all([
      kept ? Promise.resolve(kept) : watched(request, "old code").then(summarise),
      watched({ ...request, patch: where.patch }, "changed code"),
    ]);
    // Kept for next time only when the run finished: a timeout says nothing about the code.
    if (!kept && baseCache && !baseSummary.timedOut) await baseCache.set(key, baseSummary);
    const proposalSummary = summarise(proposalResult);
    // Run the change once more only when that could change the verdict (2026-11-22): not when it already counts as
    // fine (it fails only where the old code failed), and not when the code does not build, which fails the same way.
    const first = judge(baseSummary, proposalSummary);
    let rerunPassed: boolean | undefined;
    if (!proposalResult.passed && !proposalResult.timedOut && !first.ok && buildErrors(proposalResult.outputTail).length === 0) {
      rerunPassed = (await watched({ ...request, patch: where.patch }, "changed code, again")).passed;
    }
    outcome = { image: setup.image, command: setup.command, ...(rerunPassed === undefined ? first : judge(baseSummary, proposalSummary, rerunPassed)) };
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    outcome = {
      verdict: "could not run",
      ok: false,
      summary: `The project's tests could not be run: ${error.message}`,
      image: setup.image,
      command: setup.command,
      newFailures: [],
    };
  }
  if (live) {
    Object.assign(live.suite, { state: "done", verdict: outcome.verdict, newFailures: outcome.newFailures.slice(0, MAX_FAILURES) });
    live.changed();
  }
  return outcome;
}

/**
 * How a verdict ranks when suites are combined: what the implementer can fix first (so a fix round gets
 * the failing tests), then what needs a person; "already failing" and "passed" last.
 */
const RANK: TestVerdict[] = ["new failures", "failed", "timed out", "flaky", "cannot judge", "could not run", "run yourself", "already failing", "passed", "not affected"];

/** One outcome from every suite's (v5, E3): ready only when every suite is. Pure. */
export function combineSuites(outcomes: readonly SuiteOutcome[]): TestOutcome {
  if (outcomes.length === 0) throw new Error("combineSuites needs at least one suite");
  if (outcomes.length === 1) {
    const { suite: _name, ...only } = outcomes[0]!;
    return { ...only, suites: [...outcomes] };
  }
  const worst = [...outcomes].sort((a, b) => RANK.indexOf(a.verdict) - RANK.indexOf(b.verdict))[0]!;
  const ok = outcomes.every((o) => o.ok);
  const passed = outcomes.filter((o) => o.ok).length;
  // Suites that could not run did not fail: said apart, so "not passing" never sounds like a test broke.
  const notRun = outcomes.filter((o) => o.verdict === "could not run");
  const yours = outcomes.filter((o) => o.verdict === "run yourself");
  // Suites the change cannot affect were not run (2026-11-22): the counts below are of the suites that were.
  const skipped = outcomes.filter((o) => o.verdict === "not affected");
  const tested = outcomes.length - skipped.length;
  const skipNote = skipped.length > 0 ? ` Not run, as the change cannot affect ${skipped.length === 1 ? "it" : "them"}: ${skipped.map((o) => o.suite).join(", ")}.` : "";
  const summary = ok && tested === 0
    ? `The change touches nothing the project's tests can be affected by, so none were run: ${skipped.map((o) => o.suite).join(", ")}.`
    : ok && yours.length === tested
    ? `None of the project's tests can run in the test box. Run them yourself before merging: ${yours.map((o) => o.suite).join(", ")}.${skipNote}`
    : ok && yours.length > 0
    ? `The project's tests pass with the proposal in ${tested - yours.length} of ${tested} suites. Run these yourself, DevCrew cannot: ${yours.map((o) => o.suite).join(", ")}.${skipNote}`
    : ok
    ? `The project's tests pass with the proposal in ${tested === outcomes.length ? `all ${tested} suites` : `the ${tested === 1 ? "suite" : `${tested} suites`} it can affect`}, or fail only where they already failed.${skipNote}`
    : notRun.length === outcomes.length - passed
      ? `${passed} of ${outcomes.length} test suites pass with the proposal; ${notRun.length} could not run: ${notRun.map((o) => `${o.suite}: ${o.summary}`).join(" ")}`
      : `${outcomes.length - passed} of ${outcomes.length} test suites are not passing: ${outcomes
        .filter((o) => !o.ok)
        .map((o) => `${o.suite}: ${o.summary}`)
        .join(" ")}`;
  return {
    verdict: worst.verdict,
    ok,
    summary,
    image: worst.image,
    command: worst.command,
    ...(worst.base ? { base: worst.base } : {}),
    ...(worst.proposal ? { proposal: worst.proposal } : {}),
    // Named with their suite, so the implementer knows where each one is.
    newFailures: outcomes.flatMap((o) => o.newFailures.map((t) => `${o.suite}: ${t}`)),
    suites: [...outcomes],
  };
}

/**
 * Runs every suite on the base and the proposal, one suite after another (each one's base and
 * proposal side by side, as before), and combines them. A suite that cannot be run (its test box
 * is not ready) is "could not run": the change is not called tested when it was not.
 */
export async function runTestSuites(
  suites: readonly TestSuiteSetup[],
  where: { repoRoot: string; baseCommit: string; patch: string },
  run: (request: SandboxRequest) => Promise<SandboxResult> = runInSandbox,
  onSuite?: (name: string, outcome: TestOutcome) => void,
  /** Told the whole test step's state whenever it changes, for the screen (src/test-progress.ts). */
  onLive?: (live: LiveTests) => void,
  /** Where old-code results are kept between runs; without it the old code is always run. */
  baseCache?: BaseRunCache,
): Promise<TestOutcome> {
  const outcomes: SuiteOutcome[] = [];
  // Only the suites the change can affect are run (2026-11-22); the others are said, not run.
  const files = changedFiles(where.patch);
  const needed = suites.map((s) => suiteAffected(s, suites, files));
  const live: LiveTests = { suites: suites.map((s, i) => ({ suite: s.name, state: s.unavailable || !needed[i] ? "not run" : "waiting", runs: [] })) };
  const changed = () => onLive?.(live);
  changed();
  for (const [i, suite] of suites.entries()) {
    const outcome: TestOutcome = !needed[i]
      ? {
          verdict: "not affected",
          ok: true,
          summary: `Not run: the change touches nothing in ${suite.scope?.own ? `${suite.scope.folder}/ or at the project's top` : "the code this suite tests"}.`,
          image: suite.image,
          command: suite.command,
          newFailures: [],
        }
      : suite.unavailable
      ? {
          verdict: suite.runYourself ? "run yourself" : "could not run",
          ok: Boolean(suite.runYourself),
          summary: `Not run in the test box: ${suite.unavailable}.`,
          image: suite.image,
          command: suite.command,
          newFailures: [],
        }
      : await runProjectTests(suite, where, run, onLive ? { suite: live.suites[i]!, changed } : undefined, baseCache);
    if (suite.unavailable || !needed[i]) {
      live.suites[i]!.verdict = outcome.verdict;
      changed();
    }
    onSuite?.(suite.name, outcome);
    outcomes.push({ suite: suite.name, ...outcome });
  }
  return combineSuites(outcomes);
}

/** One suite's run on a commit alone, with no proposal: for checking the boxes (v5). */
export interface BaseRun {
  suite: string;
  /** "passed", "failing", "timed out" or "could not run". */
  state: "passed" | "failing" | "timed out" | "could not run";
  summary: TestRunSummary | undefined;
  /** Why it could not run. */
  why?: string;
}

/** Runs every suite once on `commit`, one after another, and says how each did. $0: no model. */
export async function runSuitesOnCommit(
  suites: readonly TestSuiteSetup[],
  where: { repoRoot: string; commit: string },
  run: (request: SandboxRequest) => Promise<SandboxResult> = runInSandbox,
  /** Told each suite's run as soon as it is done, so a later suite's trouble does not hide it. */
  onRun?: (done: BaseRun) => void,
): Promise<BaseRun[]> {
  const runs: BaseRun[] = [];
  const add = (done: BaseRun) => {
    runs.push(done);
    onRun?.(done);
  };
  for (const suite of suites) {
    if (suite.unavailable) {
      add({ suite: suite.name, state: "could not run", summary: undefined, why: suite.unavailable });
      continue;
    }
    try {
      const summary = summarise(
        await run({
          repoRoot: where.repoRoot,
          commit: where.commit,
          image: suite.image,
          command: suite.command,
          ...(suite.script !== undefined ? { script: suite.script } : {}),
          ...(suite.database ? { database: suite.database } : {}),
          ...(suite.packages ? { packages: suite.packages } : {}),
        }),
      );
      add({ suite: suite.name, state: summary.timedOut ? "timed out" : summary.exitCode === 0 ? "passed" : "failing", summary });
    } catch (error) {
      if (!(error instanceof SandboxError)) throw error;
      add({ suite: suite.name, state: "could not run", summary: undefined, why: error.message });
    }
  }
  return runs;
}
