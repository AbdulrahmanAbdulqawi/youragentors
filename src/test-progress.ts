// What a test run is doing and what failed, for the person watching (asked for by Abdulrahman, 2026-11-22): counts
// as a suite runs, read from the test tool's own output, and each failing test with the start of its error, from
// the report files (or the output, when a tool writes none). Pure: no I/O.
//
// Test names, messages and output come from the target project: untrusted data. They are cut short here, and the
// screen shows them as text only. Nothing here is ever given to a model.

/** A failing test and the start of its error. */
export interface TestFailure {
  name: string;
  message: string;
}

/** How many tests passed, failed and were skipped; total when the tool says it. Each only when known. */
export interface TestCounts {
  passed?: number;
  failed?: number;
  skipped?: number;
  total?: number;
}

/** Most failures kept per run, and characters kept of each name and message. */
export const MAX_FAILURES = 30;
const MAX_NAME = 200;
const MAX_MESSAGE = 600;

const cut = (text: string, max: number): string => {
  const one = text.replace(/\r/g, "").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
/** The first lines of an error: enough to see what went wrong, not the whole stack. */
const firstLines = (text: string, lines = 6): string => cut(text.replace(/\r/g, "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "").slice(0, lines).join("\n"), MAX_MESSAGE);
const xmlText = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#xD;|&#13;/g, "").replace(/&#xA;|&#10;/g, "\n").replace(/&amp;/g, "&");
/** Terminal colours and cursor moves (Karma redraws its progress line with them). */
// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** What a report file says beyond pass and fail: skipped tests, and each failure's message. Undefined when it is none DevCrew reads. */
export function reportDetails(text: string): ReportDetails | undefined {
  if (/"type"\s*:\s*"testStart"/.test(text)) return dartDetails(text);
  if (/<UnitTestResult\b/.test(text)) {
    let skipped = 0;
    let passed = 0;
    let failed = 0;
    const failures: TestFailure[] = [];
    for (const m of text.matchAll(/<UnitTestResult\b([^>]*?)(\/>|>([\s\S]*?)<\/UnitTestResult>)/g)) {
      const attrs = m[1]!;
      if (/\boutcome="NotExecuted"/.test(attrs)) skipped++;
      if (/\boutcome="Passed"/.test(attrs)) passed++;
      if (!/\boutcome="(Failed|Error|Timeout|Aborted)"/.test(attrs)) continue;
      failed++;
      const message = /<Message>([\s\S]*?)<\/Message>/.exec(m[3] ?? "")?.[1] ?? "";
      failures.push({ name: cut(xmlText(/\btestName="([^"]*)"/.exec(attrs)?.[1] ?? "?"), MAX_NAME), message: firstLines(xmlText(message)) });
    }
    return { passed, failed, skipped, failures: failures.slice(0, MAX_FAILURES) };
  }
  if (/<testcase\b/.test(text)) {
    let skipped = 0;
    let passed = 0;
    let failed = 0;
    const failures: TestFailure[] = [];
    for (const m of text.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const body = m[3] ?? "";
      const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
      if (/<skipped\b/.test(body)) skipped++;
      else if (!failure) passed++;
      if (!failure) continue;
      failed++;
      const name = xmlText(/\bname="([^"]*)"/.exec(m[1]!)?.[1] ?? "?");
      const cls = /\bclassname="([^"]*)"/.exec(m[1]!)?.[1];
      const message = xmlText(/\bmessage="([^"]*)"/.exec(failure[2] ?? "")?.[1] ?? "") || xmlText(failure[3] ?? "");
      failures.push({ name: cut(cls ? `${xmlText(cls)}.${name}` : name, MAX_NAME), message: firstLines(message) });
    }
    return { passed, failed, skipped, failures: failures.slice(0, MAX_FAILURES) };
  }
  return undefined;
}

/** What one report file counted, and its failures (at most MAX_FAILURES). */
export interface ReportDetails {
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
}

/** Dart's JSON reporter: errors come as their own events, joined to their test by id. */
function dartDetails(text: string): ReportDetails {
  const files = new Map<number, string>();
  const names = new Map<number, string>();
  const errors = new Map<number, string>();
  const failed: number[] = [];
  let skipped = 0;
  let passed = 0;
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
      if (typeof test?.id === "number") names.set(test.id, `${files.get(test.suiteID ?? -1) ?? "?"}: ${String(test.name ?? "?")}`);
    } else if (event.type === "error") {
      const id = Number(event.testID);
      if (!errors.has(id)) errors.set(id, String(event.error ?? ""));
    } else if (event.type === "testDone") {
      const id = Number(event.testID);
      if (event.skipped === true) skipped++;
      // Loading a file is a hidden step of its own: counted only when the file could not load.
      else if (event.result === "success") passed += /: loading \//.test(names.get(id) ?? "") ? 0 : 1;
      else if (!failed.includes(id)) failed.push(id);
    }
  }
  const failures = failed.slice(0, MAX_FAILURES).map((id) => ({ name: cut(names.get(id) ?? "?", MAX_NAME), message: firstLines(errors.get(id) ?? "") }));
  return { passed, failed: failed.length, skipped, failures };
}

/** The last match of a pattern in a text, or undefined. */
function lastMatch(text: string, pattern: RegExp): RegExpExecArray | undefined {
  let found: RegExpExecArray | undefined;
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (let m = global.exec(text); m; m = global.exec(text)) found = m;
  return found;
}

/**
 * The counts a test tool prints, read from (the end of) its output: Karma's "Executed 400 of 691 (2 FAILED)",
 * .NET's closing "Failed: 0, Passed: 2990, Skipped: 22, Total: 3012", Flutter's "+488 ~1 -156:", Jest's and
 * Vitest's "Tests: 1 failed, 30 passed, 31 total", Node's "ℹ pass 30". .NET prints nothing per passing test until
 * its closing line, so while it runs only its failures and skips can be counted.
 */
export function countsFromOutput(output: string): TestCounts {
  const text = plain(output);
  const dotnet = lastMatch(text, /Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/);
  if (dotnet) return { failed: +dotnet[1]!, passed: +dotnet[2]!, skipped: +dotnet[3]!, total: +dotnet[4]! };
  const karma = lastMatch(text, /Executed (\d+) of (\d+)(?: \((\d+) FAILED\))?(?: \(skipped (\d+)\))?/);
  if (karma) {
    const failed = Number(karma[3] ?? 0);
    const skipped = Number(karma[4] ?? 0);
    return { passed: +karma[1]! - failed, failed, skipped, total: +karma[2]! };
  }
  const flutter = lastMatch(text, /^\s*\d+:\d+ \+(\d+)(?: ~(\d+))?(?: -(\d+))?:/m);
  if (flutter) return { passed: +flutter[1]!, skipped: Number(flutter[2] ?? 0), failed: Number(flutter[3] ?? 0) };
  const jest = lastMatch(text, /^Tests:\s+(.*\d+ total)/m);
  if (jest) {
    const n = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(jest[1]!)?.[1] ?? 0);
    return { failed: n("failed"), passed: n("passed"), skipped: n("skipped") + n("todo"), total: n("total") };
  }
  const vitest = lastMatch(text, /^\s*Tests\s+(.*)\((\d+)\)\s*$/m);
  if (vitest) {
    const n = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(vitest[1]!)?.[1] ?? 0);
    return { failed: n("failed"), passed: n("passed"), skipped: n("skipped") + n("todo"), total: +vitest[2]! };
  }
  const nodePass = lastMatch(text, /^ℹ pass (\d+)/m);
  if (nodePass) {
    const fail = lastMatch(text, /^ℹ fail (\d+)/m);
    const skip = lastMatch(text, /^ℹ skipped (\d+)/m);
    const total = lastMatch(text, /^ℹ tests (\d+)/m);
    return { passed: +nodePass[1]!, failed: Number(fail?.[1] ?? 0), skipped: Number(skip?.[1] ?? 0), ...(total ? { total: +total[1]! } : {}) };
  }
  // .NET while it runs: one line per failing or skipped test.
  const failedLines = text.match(/^\s+Failed \S+ \[[^\]]*\]\s*$/gm)?.length ?? 0;
  const skippedLines = text.match(/^\s+Skipped \S+ \[[^\]]*\]\s*$/gm)?.length ?? 0;
  if (failedLines + skippedLines > 0) return { failed: failedLines, skipped: skippedLines };
  return {};
}

/** Most build errors kept from one output. */
export const MAX_BUILD_ERRORS = 10;

/**
 * Errors that stop the code from building, so no test can run: TypeScript's "error TS2345", C#'s "error CS0103",
 * Dart's "file.dart:12:5: Error:". Each once, as the tool printed it, cut short. Found on ReelHub's spec 2
 * (2026-11-22): one type error stopped all 691 Angular tests, and it sat in the middle of 8 KB of build log.
 */
export function buildErrors(output: string): string[] {
  const out: string[] = [];
  for (const raw of plain(output).replace(/\r/g, "").split("\n")) {
    const line = raw.trim().replace(/^Error:\s+/, "");
    if (!/\berror (TS|CS)\d{3,5}\b|\.dart:\d+:\d+: Error:/.test(line)) continue;
    const text = cut(line.replace(/\s*\[[^\]]*\.(cs|fs|vb)proj\]$/, ""), 300);
    if (!out.includes(text)) out.push(text);
    if (out.length >= MAX_BUILD_ERRORS) break;
  }
  return out;
}

/** Failing tests named in a test tool's output, with the lines after each: for tools that wrote no report (Karma). */
export function failuresFromOutput(output: string): TestFailure[] {
  const lines = plain(output).replace(/\r/g, "").split("\n");
  const failures: TestFailure[] = [];
  const seen = new Set<string>();
  // A build error first: until it is fixed, no test runs at all.
  for (const error of buildErrors(output)) {
    const where = /([\w./\\-]+\.(?:ts|tsx|cs|dart):\d+(?::\d+)?)/.exec(error)?.[1];
    failures.push({ name: `Build error${where ? ` in ${where}` : ""}`, message: error });
  }
  for (let i = 0; i < lines.length && failures.length < MAX_FAILURES; i++) {
    const line = lines[i]!;
    // Karma: "Chrome Headless 156.0.0.0 (Linux 0.0.0) InboxComponent shows the platform FAILED"
    const karma = /^\S.*?\([^)]*\) (.+) FAILED$/.exec(line.trim());
    // .NET: "  Failed ReelHub.Tests.X.Y [12 ms]", then "  Error Message:" and its lines.
    const dotnet = /^\s+Failed (\S+) \[[^\]]*\]\s*$/.exec(line);
    const name = karma?.[1] ?? dotnet?.[1];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const after: string[] = [];
    for (let j = i + 1; j < lines.length && after.length < 6; j++) {
      const next = lines[j]!;
      if (karma ? !/^\s/.test(next) : /^\s+(Failed|Passed|Skipped) \S+ \[/.test(next) || /^\s+Stack Trace:/.test(next)) break;
      if (/^\s+Error Message:\s*$/.test(next)) continue;
      after.push(next.trim());
    }
    failures.push({ name: cut(name, MAX_NAME), message: firstLines(after.join("\n")) });
  }
  return failures;
}

/** The last line of output worth showing: no progress redraws, no blank lines. */
export function lastLine(output: string): string {
  const lines = plain(output).replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  return cut(lines.at(-1) ?? "", 200);
}

/** One run of a suite, as the person sees it while it goes and after. */
export interface LiveRun {
  /** Which code it tests. */
  which: "old code" | "changed code" | "changed code, again";
  state: "waiting" | "running" | "done";
  startedAt?: string;
  endedAt?: string;
  counts: TestCounts;
  /** Failing tests seen so far (names only while it runs; with messages once done). */
  failures: TestFailure[];
  lastLine: string;
  /** Once done: passed, failed, or timed out. */
  result?: "passed" | "failed" | "timed out";
  /** The old code's result was kept from an earlier run of the same commit in the same box, so it was not run again. */
  reused?: boolean;
}

/** A suite in the test step: its runs, and once judged, its verdict. */
export interface LiveSuite {
  suite: string;
  state: "waiting" | "running" | "done" | "not run";
  runs: LiveRun[];
  verdict?: string;
  /** Tests that fail only with the change. */
  newFailures?: string[];
}

/** The whole test step of one change, for the screen. `agent` names the spec in a plan run. */
export interface LiveTests {
  agent?: string;
  suites: LiveSuite[];
}

/** Output kept per run to read counts and failures from: the end of it. */
export const LIVE_KEEP_CHARS = 64 * 1024;

/**
 * Follows one run's output: keeps its end, and after each chunk updates `run` (counts, failing names, last line).
 * Returns the function to give each chunk to.
 */
export function followOutput(run: LiveRun, changed: () => void, everyMs = 500, now: () => number = Date.now): (chunk: string) => void {
  let kept = "";
  let readAt = -Infinity;
  return (chunk: string) => {
    kept = (kept + chunk).slice(-LIVE_KEEP_CHARS);
    // Read at most every `everyMs`: a build can print thousands of lines a second. The run's end is read from its result.
    if (now() - readAt < everyMs) return;
    readAt = now();
    const counts = countsFromOutput(kept);
    if (Object.keys(counts).length > 0) run.counts = counts;
    const failures = failuresFromOutput(kept);
    // Names collected so far stay, even when their lines have scrolled out of what is kept.
    for (const f of failures) if (!run.failures.some((g) => g.name === f.name) && run.failures.length < MAX_FAILURES) run.failures.push(f);
    run.lastLine = lastLine(kept.slice(-4096)) || run.lastLine;
    changed();
  };
}
