import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, mkdir, utimes, writeFile, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { runContract } from "./contract.ts";
import { baseFileReader } from "./edits.ts";
import { copyPractice, loadPracticeBugs, readFix, removeOldCopies } from "./practice.ts";
import { allowsFile } from "./spec.ts";

const run = promisify(execFile);

const scratch = await mkdtemp(path.join(tmpdir(), "devcrew-practice-test-"));
after(() => rm(scratch, { recursive: true, force: true }));

let next = 0;
/** A fresh lesson id for each copy. */
const lessonId = () => (next++).toString(16).padStart(12, "0");

/** Runs the practice project's own tests in `root`; the exit code, 0 when they all pass. */
async function projectTests(root: string): Promise<number> {
  // Node marks a test run's child processes as part of it (NODE_TEST_CONTEXT); a child test run so marked reports to
  // this one and exits 0 whatever its tests did. The project's tests run as a run of their own.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    await run(process.execPath, ["--test"], { cwd: root, env });
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? 1;
  }
}

test("the practice bugs are listed easiest first, each with a valid spec", async () => {
  const bugs = await loadPracticeBugs();
  assert.deepEqual(bugs.map((b) => [b.id, b.difficulty]), [["booking-date", 1], ["order-total", 2], ["opening-hours", 3]]);
  for (const bug of bugs) assert.ok(bug.spec.checks.length > 0, `${bug.id} has code checks`);
});

test("the project's own tests pass as it is, so the bugs are not caught yet", async () => {
  const { root } = await copyPractice(lessonId(), scratch);
  assert.equal(await projectTests(root), 0);
});

for (const bug of await loadPracticeBugs()) {
  test(`${bug.id}: the spec's checks fail on the project and pass with the known fix`, async () => {
    const { root, baseCommit } = await copyPractice(lessonId(), scratch);
    const readBase = baseFileReader(root, baseCommit);
    const fix = await readFix(bug);

    for (const file of fix.keys()) assert.ok(allowsFile(bug.spec.files, file), `the fix of ${bug.id} only touches files its spec allows (${file})`);

    const before = await runContract(bug.spec, new Map(), readBase);
    assert.equal(before.passed, false, `${bug.id}'s checks must fail before the fix`);
    assert.ok(before.checks.every((c) => !c.passed), `every check of ${bug.id} fails before the fix: ${before.checks.filter((c) => c.passed).map((c) => c.id).join(", ")}`);

    const afterFix = await runContract(bug.spec, fix, readBase);
    assert.equal(afterFix.passed, true, `${bug.id}'s checks pass with the fix: ${afterFix.checks.filter((c) => !c.passed).map((c) => `${c.id} (${c.reason})`).join(", ")}`);
  });

  test(`${bug.id}: the fix's new test fails without the fix, and every test passes with it`, async () => {
    const fix = await readFix(bug);
    const testFiles = [...fix.keys()].filter((file) => file.startsWith("test/"));
    assert.ok(testFiles.length > 0, `the fix of ${bug.id} adds a test`);

    const onlyTests = await copyPractice(lessonId(), scratch);
    for (const file of testFiles) await writeFile(path.join(onlyTests.root, file), fix.get(file)!);
    assert.notEqual(await projectTests(onlyTests.root), 0, `the new test of ${bug.id} must fail on the buggy code`);

    const fixed = await copyPractice(lessonId(), scratch);
    for (const [file, text] of fix) await writeFile(path.join(fixed.root, file), text);
    assert.equal(await projectTests(fixed.root), 0, `every test passes with the fix of ${bug.id}`);
  });
}

test("a copy is a git repository of its own, and the original is untouched", async () => {
  const { root, baseCommit } = await copyPractice(lessonId(), scratch);
  assert.match(baseCommit, /^[0-9a-f]{40}$/);
  const { stdout } = await run("git", ["-C", root, "status", "--porcelain"]);
  assert.equal(stdout, "", "the copy is committed whole");
  const { stdout: top } = await run("git", ["-C", root, "rev-parse", "--show-toplevel"]);
  // Real paths on both sides: on Windows the temp folder can come back in its short form (C:\Users\ABDULR~1\...)
  // while git prints the long one, and the two name the same folder.
  assert.equal(await realpath(top.trim()), await realpath(root), "the copy is not inside DevCrew's own repository");
});

test("a copy is refused for a name that is not a lesson id, and never made twice", async () => {
  await assert.rejects(copyPractice("../escape", scratch), /not a lesson id/);
  await assert.rejects(copyPractice("ABCDEF123456", scratch), /not a lesson id/);
  const id = lessonId();
  await copyPractice(id, scratch);
  await assert.rejects(copyPractice(id, scratch), /already exists/);
});

test("old copies are removed, newer ones and other folders are kept", async () => {
  const into = path.join(scratch, "old-copies");
  await mkdir(path.join(into, "aaaaaaaaaaaa"), { recursive: true });
  await mkdir(path.join(into, "bbbbbbbbbbbb"), { recursive: true });
  await mkdir(path.join(into, "not-a-lesson"), { recursive: true });
  const now = new Date("2026-12-31T00:00:00Z");
  const old = new Date("2026-11-01T00:00:00Z");
  await utimes(path.join(into, "aaaaaaaaaaaa"), old, old);
  await utimes(path.join(into, "not-a-lesson"), old, old);
  await utimes(path.join(into, "bbbbbbbbbbbb"), now, now);
  assert.deepEqual(await removeOldCopies(into, now), ["aaaaaaaaaaaa"]);
  assert.deepEqual((await readdir(into)).sort(), ["bbbbbbbbbbbb", "not-a-lesson"]);
  assert.deepEqual(await removeOldCopies(path.join(scratch, "none-yet"), now), []);
});
