import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { allowsFile, loadSpec, parseSpec, SpecError } from "./spec.ts";

const valid = () => ({
  ticket: "Checkout crashes with an unknown coupon code.",
  goal: "Charge the full price when the code is unknown.",
  files: ["src/checkout.js", "./test/*.test.js", "docs\\notes.md"],
  checks: [{ id: "has-test", file: "test/checkout.test.js", pattern: "^test\\(", must: "match", why: "a test exists" }],
  forYou: ["A known code still gives the discount."],
});

/** The problems a spec is refused with; fails the test if it is accepted. */
function problemsOf(json: unknown): string[] {
  try {
    parseSpec(json, "spec.json");
  } catch (error) {
    assert.ok(error instanceof SpecError, `expected a SpecError, got ${String(error)}`);
    assert.match(error.message, /^spec\.json is not a valid spec:\n  - /);
    return error.problems;
  }
  assert.fail("the spec was accepted");
}

test("a valid spec is read, with its paths normalised", () => {
  const spec = parseSpec(valid(), "spec.json");
  assert.deepEqual(spec.files, ["src/checkout.js", "test/*.test.js", "docs/notes.md"]);
  assert.equal(spec.checks[0]!.must, "match");
  assert.deepEqual(spec.forYou, ["A known code still gives the discount."]);
  const { forYou: _, ...withoutForYou } = valid();
  assert.deepEqual(parseSpec(withoutForYou, "spec.json").forYou, [], "checks for a person are optional");
});

test("the example spec in specs/ is valid", async () => {
  const spec = await loadSpec(path.join(import.meta.dirname, "..", "specs", "unknown-coupon.json"));
  assert.ok(spec.checks.length >= 1);
});

test("every problem is listed at once, each with where it is", () => {
  const problems = problemsOf({
    ticket: "  ",
    goal: "",
    files: [],
    checks: [{ id: "a", file: "x.js", pattern: "x", must: "maybe", why: "w" }],
    extra: true,
  });
  assert.deepEqual(problems.sort(), [
    "checks[0].must: must is \"match\" or \"not match\"",
    "files: list at least one file the change may touch",
    "goal: the goal is empty",
    "ticket: the ticket is empty",
    'Unrecognized key: "extra"',
  ].sort());
});

test("a spec needs a contract: at least one code check, with unique ids", () => {
  assert.deepEqual(problemsOf({ ...valid(), checks: [] }), [
    "checks: add at least one code check: the contract is what says the change is done",
  ]);
  const check = valid().checks[0]!;
  assert.deepEqual(problemsOf({ ...valid(), checks: [check, check] }), ['checks: the id "has-test" is used twice']);
  assert.deepEqual(problemsOf({ ...valid(), checks: undefined }), ["checks: Invalid input: expected array, received undefined"]);
});

test("a pattern that does not compile is refused with the reason", () => {
  const problems = problemsOf({ ...valid(), checks: [{ ...valid().checks[0], pattern: "total(" }] });
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^checks\[0\]\.pattern: the pattern does not compile: .*/);
});

test("a path that leaves the repository, or enters .git, is refused", () => {
  const problems = problemsOf({
    ...valid(),
    files: ["../other/secret.js", "/etc/passwd", "C:\\Windows\\x.js", "src/../../x.js", ".git/config"],
    checks: [{ ...valid().checks[0], file: "../outside.js" }],
  });
  assert.deepEqual(problems, [
    'files[0]: "../other/secret.js": the path may not leave the repository or enter .git',
    'files[1]: "/etc/passwd": the path must be relative to the repository root',
    'files[2]: "C:\\Windows\\x.js": the path must be relative to the repository root',
    'files[3]: "src/../../x.js": the path may not leave the repository or enter .git',
    'files[4]: ".git/config": the path may not leave the repository or enter .git',
    'checks[0].file: "../outside.js": the path may not leave the repository or enter .git',
  ]);
});

test("file patterns use * and ** only, never allow every file, and a check names one file", () => {
  const problems = problemsOf({
    ...valid(),
    files: ["src/**/*.js", "src/?.js", "src/{a,b}.js", "**", "*", "**/*"],
    checks: [{ ...valid().checks[0], file: "test/*.test.js" }],
  });
  assert.deepEqual(problems, [
    'files[1]: "src/?.js": only * and ** are supported in file patterns',
    'files[2]: "src/{a,b}.js": only * and ** are supported in file patterns',
    'files[3]: "**" allows every file; name the files or folders the change may touch',
    'files[4]: "*" allows every file; name the files or folders the change may touch',
    'files[5]: "**/*" allows every file; name the files or folders the change may touch',
    'checks[0].file: "test/*.test.js": a check names one file, not a pattern',
  ]);
});

test("a file that is missing or not JSON fails with a clear message", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-spec-"));
  try {
    const broken = path.join(dir, "broken.json");
    writeFileSync(broken, "{ not json");
    await assert.rejects(loadSpec(broken), (error: SpecError) => /it is not valid JSON/.test(error.problems[0]!));
    await assert.rejects(loadSpec(path.join(dir, "missing.json")), (error: SpecError) =>
      /it cannot be read/.test(error.problems[0]!),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allowsFile: a path names a file or a folder, * stays in one folder, ** spans any depth", () => {
  const files = ["src/checkout.js", "docs/", "test/*.test.js", "lib/**/*.ts", "app/**"];
  const allowed = (p: string) => allowsFile(files, p);
  assert.ok(allowed("src/checkout.js"));
  assert.ok(!allowed("src/checkout.jsx"), "a file name is not a prefix");
  assert.ok(allowed("docs/a.md") && allowed("docs/deep/b.md"), "a folder allows everything in it");
  assert.ok(!allowed("docsx/a.md"));
  assert.ok(allowed("test/cart.test.js"));
  assert.ok(!allowed("test/unit/cart.test.js"), "* does not cross a folder");
  assert.ok(!allowed("test/cart.test.jsx"));
  assert.ok(allowed("lib/a.ts") && allowed("lib/x/y/a.ts"), "**/ is zero or more folders");
  assert.ok(!allowed("lib/a.tsx") && !allowed("libx/a.ts"));
  assert.ok(allowed("app/a/b/c.cs"));
  assert.ok(!allowed("README.md"));
  assert.ok(allowsFile(["src/a.b+c.js"], "src/a.b+c.js") && !allowsFile(["src/a.b+c.js"], "src/aXb+c.js"), "dots and pluses are literal");
  assert.ok(!allowsFile(["src/*.js"], "src/a.js?") && allowsFile(["src/?.js"], "src/?.js") && !allowsFile(["src/?.js"], "src/a.js"));
});

test("a spec that still has the draft line is refused, with its other problems listed too", () => {
  const problems = problemsOf({ draft: "edit me", ...valid(), goal: "" });
  assert.deepEqual(problems, [
    'it is still a draft from implement-spec: read it, edit it, and delete the "draft" line before implementing it',
    "goal: the goal is empty",
  ]);
  assert.deepEqual(problemsOf({ draft: "edit me", ...valid() }).length, 1, "a draft that is otherwise valid is still refused");
});

test("a title is optional, at most 72 characters, and never empty", () => {
  assert.equal(parseSpec(valid(), "spec.json").title, undefined, "a spec without a title is still valid");
  assert.equal(parseSpec({ ...valid(), title: "  Charge the full price for an unknown coupon " }, "spec.json").title, "Charge the full price for an unknown coupon");
  assert.match(problemsOf({ ...valid(), title: "   " }).join(" "), /title is empty/);
  assert.match(problemsOf({ ...valid(), title: "x".repeat(73) }).join(" "), /longer than 72/);
});

test("a question only the person can answer keeps the spec from running until it is answered", () => {
  // Asked for by Abdulrahman, 2026-11-22: a decision DevCrew cannot make opens a box for him, and nothing is built on a guess.
  const asked = {
    ...valid(),
    decisions: [{ question: "Where does the account ID come from?", why: "Webhooks are keyed by it.", options: ["Looked up from the token", "Typed in by the customer"] }],
  };
  assert.deepEqual(problemsOf(asked), ["decisions[0]: answer this question before the spec can run: Where does the account ID come from?"]);
  assert.deepEqual(problemsOf({ ...asked, decisions: [{ ...asked.decisions[0], answer: "   " }] }).length, 1, "blank is not an answer");
  // A draft may hold it open; the person's answer, an option or their own words, lets it run.
  assert.equal(parseSpec(asked, "draft", { open: true }).decisions![0]!.answer, "");
  const answered = parseSpec({ ...asked, decisions: [{ ...asked.decisions[0], answer: "Typed in by the customer" }] }, "spec.json");
  assert.equal(answered.decisions![0]!.answer, "Typed in by the customer");
  assert.deepEqual(parseSpec(valid(), "spec.json").decisions, [], "no questions: nothing to answer");
});
