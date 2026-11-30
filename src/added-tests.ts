// The test a change added, in any language (Mentor v2, item N4): the code "your turn" hides one line of.
//
// Mentor v1 only knew JavaScript `test(` blocks, so a C# or Python project's lesson would quietly lose its exercise.
// Here a test file is recognised by the usual names and folders of each language, and the test it gained is either its
// new `test(` blocks (exactly as before, so the practice restaurant's exercises do not change) or, for any other
// language, the lines the change added between the parts of the file it left alone. Pure: no I/O.

import { newTests } from "./teacher-golden.ts";

/** The most lines of added test code the teacher is shown: one test, not a file. */
export const MAX_TEST_LINES = 80;

/** File names that are tests in the usual languages. */
const TEST_NAMES = [
  /\.(test|spec)\.[A-Za-z0-9]+$/, // booking.test.js, cart.spec.ts
  /Tests?\.(cs|java|kt|php)$/, // RegistrationWaitlistTests.cs, CartTest.java
  /_test\.(go|py|rb|exs?)$/, // cart_test.go, cart_test.py
  /^test_[^/]+\.py$/, // test_cart.py
  /_spec\.rb$/, // cart_spec.rb
];
/** Folders that hold tests: test/, tests/, __tests__/, spec/, and a .NET test project such as YemeniBreeze.Tests/. */
const TEST_FOLDERS = /(^|\/)(test|tests|__tests__|spec)\/|(^|\/)[^/]+\.Tests?\//;

/** Whether a path, with forward slashes, is a test file. */
export function isTestFile(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return TEST_FOLDERS.test(file) || TEST_NAMES.some((pattern) => pattern.test(name));
}

/** The most lines on either side that are compared line by line; a bigger test file is taken whole between its ends. */
export const MAX_DIFF_LINES = 2000;

/**
 * The lines `fixed` has that `base` does not: for a new file, all of it; for a file changed in several places, the
 * longest run of lines it added, so a line the change left alone is never shown as its test. (On yemenbreeze,
 * 2026-11-27, a date fixed near a test file's top and a test added at its bottom gave every test in between, and the
 * exercise hid a line the crew never wrote.) Blank lines at either end are dropped, and at most MAX_TEST_LINES are kept.
 * Empty when the change only removed lines.
 */
export function addedLines(base: string, fixed: string): string {
  const before = base === "" ? [] : base.split(/\r?\n/);
  const after = fixed.split(/\r?\n/);
  let top = 0;
  while (top < before.length && top < after.length && before[top] === after[top]) top++;
  let bottom = 0;
  while (bottom < before.length - top && bottom < after.length - top && before[before.length - 1 - bottom] === after[after.length - 1 - bottom]) bottom++;
  const added = longestAddedRun(before.slice(top, before.length - bottom), after.slice(top, after.length - bottom));
  while (added.length > 0 && added[0]!.trim() === "") added.shift();
  while (added.length > 0 && added.at(-1)!.trim() === "") added.pop();
  return added.slice(0, MAX_TEST_LINES).join("\n");
}

/**
 * Of the lines in `after` that are not in a longest common run of lines with `before` (what the change added), the
 * longest unbroken stretch, by lines that are not blank. All of `after` when `before` is empty, or when either side is
 * over MAX_DIFF_LINES.
 */
function longestAddedRun(before: readonly string[], after: readonly string[]): string[] {
  if (before.length === 0 || before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) return [...after];
  // common[i][j]: the longest common run of lines of before[i..] and after[j..].
  const width = after.length + 1;
  const common = new Uint16Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      common[i * width + j] = before[i] === after[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const kept = new Array<boolean>(after.length).fill(false);
  for (let i = 0, j = 0; i < before.length && j < after.length; ) {
    if (before[i] === after[j]) {
      kept[j] = true;
      i++;
      j++;
    } else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i++;
    else j++;
  }
  let best: string[] = [];
  let bestLines = 0;
  let run: string[] = [];
  for (let j = 0; j <= after.length; j++) {
    if (j < after.length && !kept[j]) {
      run.push(after[j]!);
      continue;
    }
    const lines = run.filter((line) => line.trim() !== "").length;
    if (lines > bestLines) {
      best = run;
      bestLines = lines;
    }
    run = [];
  }
  return best;
}

/** The test one file gained: its new JavaScript `test(` blocks when it has any (as in Mentor v1), else its added lines. */
export function addedTestCode(base: string, fixed: string): string {
  const blocks = newTests(base, fixed);
  return blocks !== "" ? blocks : addedLines(base, fixed);
}

/** The test a change added: of the test files it changed, the one that gained the most lines. Empty when none did. */
export function newTestOf(changes: readonly { file: string; base: string; fixed: string }[]): string {
  let best = "";
  let bestLines = 0;
  for (const change of changes) {
    if (!isTestFile(change.file)) continue;
    const code = addedTestCode(change.base, change.fixed);
    const lines = code.split("\n").filter((line) => line.trim() !== "").length;
    if (lines > bestLines) {
      best = code;
      bestLines = lines;
    }
  }
  return best;
}
