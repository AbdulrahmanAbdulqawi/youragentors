// The validation contract: the spec's code checks, run against the proposed
// files by plain code. No model is involved, so nothing in the change can talk
// its way past a check.
//
// A check reads the file as the proposal leaves it: the new text when an
// accepted edit touched it, otherwise the base version. A file that is in
// neither (proposals cannot delete files, so it was never there) fails its
// check whatever `must` says: a check that passes because its file is missing
// would hide a mistake in the spec or the change.

import type { ReadBase } from "./edits.ts";
import { CHECK_FLAGS, type CodeCheck } from "./spec.ts";

export interface CheckResult extends CodeCheck {
  passed: boolean;
  /** Which version of the file was checked. */
  source: "proposal" | "base" | "missing" | "unreadable";
  /** The first line the pattern matched, when it matched. */
  match?: { line: number; text: string };
  /** Why it failed, as a sentence. Absent when it passed. */
  reason?: string;
}

export interface ContractResult {
  checks: CheckResult[];
  /** True when every code check passed. */
  passed: boolean;
  /** The spec's checks for a person, passed through to be read. */
  forYou: string[];
}

/** The longest stretch of a matched line that is reported. */
const MAX_LINE_CHARS = 200;

function firstMatch(text: string, pattern: string): { line: number; text: string } | undefined {
  // LF only, so `$` (which stops before \n, not before \r) works on CRLF files too.
  const lf = text.replace(/\r\n/g, "\n");
  const found = new RegExp(pattern, CHECK_FLAGS).exec(lf);
  if (!found) return undefined;
  const start = lf.lastIndexOf("\n", found.index - 1) + 1;
  const end = lf.indexOf("\n", found.index);
  const line = lf.slice(start, end < 0 ? undefined : end);
  return {
    line: lf.slice(0, found.index).split("\n").length,
    text: line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line,
  };
}

/**
 * Runs each code check against the proposed files (path to new text, from
 * checkEdits) or, for a file the proposal did not touch, the base version.
 */
export async function runContract(
  spec: { checks: CodeCheck[]; forYou: string[] },
  proposed: ReadonlyMap<string, string>,
  readBase: ReadBase,
): Promise<ContractResult> {
  const checks: CheckResult[] = [];
  for (const check of spec.checks) {
    let text = proposed.get(check.file);
    let source: CheckResult["source"] = "proposal";
    if (text === undefined) {
      const base = await readBase(check.file);
      if ("missing" in base) {
        checks.push({ ...check, passed: false, source: "missing", reason: "the file is not in the proposed change or the base" });
        continue;
      }
      if ("refused" in base) {
        checks.push({ ...check, passed: false, source: "unreadable", reason: `the file cannot be checked: ${base.refused}` });
        continue;
      }
      text = base.text;
      source = "base";
    }
    const match = firstMatch(text, check.pattern);
    const passed = check.must === "match" ? match !== undefined : match === undefined;
    const reason = passed
      ? undefined
      : check.must === "match"
        ? "the pattern does not match the file"
        : `the pattern matches line ${match!.line}, and must not`;
    checks.push({ ...check, passed, source, ...(match ? { match } : {}), ...(reason ? { reason } : {}) });
  }
  return { checks, passed: checks.every((c) => c.passed), forYou: spec.forYou };
}

/** The contract's result as plain text: one line per check, then the checks for a person. */
export function describeContract(result: ContractResult): string {
  const passed = result.checks.filter((c) => c.passed).length;
  const lines = [`Contract: ${passed} of ${result.checks.length} code checks passed.`];
  for (const c of result.checks) {
    const where = c.match ? `${c.file}:${c.match.line}` : c.file;
    const version = c.source === "base" ? " (not changed by the proposal)" : "";
    const rule = `must ${c.must} /${c.pattern}/`;
    lines.push(
      c.passed
        ? `  PASS ${c.id}: ${where}${version} ${rule}${c.match ? `: ${c.match.text.trim()}` : ""}`
        : `  FAIL ${c.id}: ${where}${version} ${rule}: ${c.reason}. Why it matters: ${c.why}`,
    );
  }
  if (result.forYou.length > 0) {
    lines.push("For you to check:", ...result.forYou.map((item) => `  - ${item}`));
  }
  return lines.join("\n");
}
