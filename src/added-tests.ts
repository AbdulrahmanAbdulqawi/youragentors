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

/**
 * The lines `fixed` has that `base` does not, between the lines at the top and at the bottom that both share: for a new
 * file, all of it; for a test added to an existing file, that test. Blank lines at either end are dropped, and at most
 * MAX_TEST_LINES are kept. Empty when the change only removed lines.
 */
export function addedLines(base: string, fixed: string): string {
  const before = base === "" ? [] : base.split(/\r?\n/);
  const after = fixed.split(/\r?\n/);
  let top = 0;
  while (top < before.length && top < after.length && before[top] === after[top]) top++;
  let bottom = 0;
  while (bottom < before.length - top && bottom < after.length - top && before[before.length - 1 - bottom] === after[after.length - 1 - bottom]) bottom++;
  const added = after.slice(top, after.length - bottom);
  while (added.length > 0 && added[0]!.trim() === "") added.shift();
  while (added.length > 0 && added.at(-1)!.trim() === "") added.pop();
  return added.slice(0, MAX_TEST_LINES).join("\n");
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
