import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { CallModel, ModelRequest } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { baseFileReader } from "./edits.ts";
import { fakeRuns } from "./fake-runs.ts";
import { lessonProposalFiles } from "./lesson-proposal.ts";
import { answer, type ImplementArgs, implementWithPipeline, type LessonRunDeps, projectBugId, startLesson } from "./lesson-run.ts";
import { type FetchPrBranch, type FindProject, projectSource, SourceError, TICKET_MAX_CHARS } from "./lesson-source.ts";
import { fetchPrBranch } from "./pr-branch.ts";
import type { Spec } from "./spec.ts";

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
}

/** Every file under `root`, .git included, with its hash: equal before and after means nothing was written. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out.sort();
}

const CHECKOUT =
  'const { findCoupon } = require("./cart");\n\nfunction total(items, coupons, code) {\n  const coupon = findCoupon(coupons, code);\n  return 100;\n}\nmodule.exports = { total };\n';

/**
 * A learner's project: committed on `main`, then with work that was never committed (an edited file and an untracked
 * .env), which a lesson must never see. A tag `v1` too, which is not a branch.
 */
function makeProject(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-lesson-project-"));
  folders.push(repo);
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src/cart.js"), 'function findCoupon(coupons, code) {\n  const c = coupons.find((x) => x.code === code);\n  if (!c) throw new Error("Unknown coupon: " + code);\n  return c;\n}\nmodule.exports = { findCoupon };\n');
  writeFileSync(path.join(repo, "src/checkout.js"), CHECKOUT);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "tag", "v1");
  writeFileSync(path.join(repo, "src/checkout.js"), `// edited, never saved\n${CHECKOUT}`);
  writeFileSync(path.join(repo, ".env"), "SECRET=do-not-read\n");
  return repo;
}

const projectFinder =
  (repo: string): FindProject =>
  async (name) =>
    name === "shop" ? repo : undefined;

test("a project lesson is refused for an unknown project, a missing branch, a bad branch name and an empty or long task", async () => {
  const find = projectFinder(makeProject());
  const ok = { project: "shop", branch: "main", ticket: "Checkout crashes on an unknown coupon code." };
  const refused = async (input: Partial<typeof ok>, message: RegExp) => {
    await assert.rejects(projectSource(find, { ...ok, ...input }), (error: unknown) => error instanceof SourceError && message.test(error.message));
  };
  await refused({ project: "nope" }, /no project called "nope" on the Projects page/);
  await refused({ project: "  " }, /Pick one of your projects/);
  await refused({ branch: "feature/none" }, /has no branch called "feature\/none"/);
  await refused({ branch: "v1" }, /has no branch called "v1"/); // a tag is not a branch
  for (const branch of ["", "-main", "../main", "main..other", "main branch"]) await refused({ branch }, /is not a branch name/);
  await refused({ ticket: "   " }, /Write the task first/);
  await refused({ ticket: "x".repeat(TICKET_MAX_CHARS + 1) }, /too long/);
  // And the right ones pass.
  const source = await projectSource(find, ok);
  assert.equal(source.project, "shop");
  assert.equal(source.branch, "main");
});

test("a project lesson's base is the branch's commit: never the working tree, never an untracked .env", async () => {
  const repo = makeProject();
  const source = await projectSource(projectFinder(repo), { project: "shop", branch: " main ", ticket: "  Checkout crashes on an unknown coupon code.  " });
  assert.equal(source.baseCommit, git(repo, "rev-parse", "refs/heads/main"));
  assert.equal(source.ticket, "Checkout crashes on an unknown coupon code.", "the task is kept as typed, trimmed");
  const read = baseFileReader(source.root, source.baseCommit);
  assert.deepEqual(await read("src/checkout.js"), { text: CHECKOUT }, "the committed file, not the edit that was never saved");
  assert.deepEqual(await read(".env"), { missing: true }, "an untracked file is not in the base");
});

// The plan a project lesson works from (in Mentor v2 the crew drafts it and the learner OKs it, item N3).
const spec: Spec = {
  ticket: "Checkout crashes on an unknown coupon code.",
  goal: "Charge the full price when the code is unknown.",
  files: ["src/checkout.js", "test/checkout.test.js"],
  checks: [
    { id: "test-calls-total", file: "test/checkout.test.js", pattern: "total\\(", must: "match", why: "a test calls total" },
    { id: "cart-still-throws", file: "src/cart.js", pattern: "throw new Error", must: "match", why: "other callers rely on it" },
  ],
  forYou: ["A known code still gives the discount."],
};
const NEW_TEST = 'test("an unknown code charges the full price", () => {\n  assert.equal(total([], [], "NOPE"), 100);\n});\n';
const edits = {
  edits: [
    { file: "src/checkout.js", find: "  const coupon = findCoupon(coupons, code);", replace: "  const coupon = coupons.find((c) => c.code === code);" },
    { file: "test/checkout.test.js", content: NEW_TEST },
  ],
  handoff: "Unknown codes now charge the full price.",
};

/** One fake model for the whole lesson: the implementer, the three reviewers and the teacher's six kinds of call. */
function lessonModel() {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async (request) => {
    requests.push(request);
    const usage = { inputTokens: 300, outputTokens: 80, apiDurationMs: 300, costUsd: 0.01 };
    const s = request.system;
    if (/You are the implementer/.test(s)) return { ...usage, costUsd: 0.04, text: JSON.stringify(edits) };
    if (/You are the \w+ reviewer/.test(s)) return { ...usage, costUsd: 0.02, text: '{"findings": []}' };
    const text = s.includes("Explain the task")
      ? '{"explanation": "الزبون يكتب رمز خصم غلط والموقع يطيح."}'
      : s.includes("guess where the problem is")
        ? '{"question": "وين المشكلة؟", "options": ["في حساب المجموع", "في لون الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
        : s.includes("Explain this stage")
          ? '{"explanation": "الفريق خلّص هذي الخطوة."}'
          : s.includes("Make the exercise")
            ? JSON.stringify({ line: 'assert.equal(total([], [], "NOPE"), 100);', options: ['assert.equal(total([], [], "NOPE"), 100);', 'assert.equal(total([], [], "NOPE"), 0);', "assert.ok(true);"], correct: 0 })
            : s.includes("checks the learner understood")
              ? '{"question": "ليش كان الموقع يطيح؟", "options": ["رمز غلط كان يرمي خطأ", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
              : '{"explanation": "فكّر مرة ثانية."}';
    return { ...usage, text };
  };
  return { callModel, requests };
}

test("a whole project lesson reads the project in place, at its base, and leaves every file of it as it was", async () => {
  const repo = makeProject();
  const before = snapshot(repo);
  const source = await projectSource(projectFinder(repo), { project: "shop", branch: "main", ticket: spec.ticket });
  const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });
  const { answer: runLog } = fakeRuns();
  // "shop" is on the Projects page, with no tests set up and none found: the run looks it up (item N9) and runs none.
  const projectsPage = (sql: string) =>
    sql.includes("SELECT test_image, test_command FROM repos") ? { rows: [{ test_image: null, test_command: null }], rowCount: 1 }
      : sql.includes("SELECT root, detected_tests FROM repos") ? { rows: [{ root: repo, detected_tests: null }], rowCount: 1 }
        : undefined;
  const db = { query: async (sql: string, params?: unknown[]) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : (projectsPage(sql) ?? runLog(sql, params) ?? { rows: [], rowCount: 0 })) } as unknown as Db;
  const { callModel, requests } = lessonModel();
  const pipeline = implementWithPipeline({ db, config, callModel });
  const implemented: ImplementArgs[] = [];
  let copies = 0;
  const deps: LessonRunDeps = {
    teach: { db, config, callModel, order: (n) => [...Array(n).keys()] },
    bugs: [],
    copy: async () => {
      copies++;
      throw new Error("a project lesson never makes a copy");
    },
    readBase: async (root, baseCommit, file) => {
      const found = await baseFileReader(root, baseCommit)(file);
      return "text" in found ? found.text : undefined;
    },
    implement: (args) => {
      implemented.push(args);
      return pipeline(args);
    },
    save: async () => {},
    now: () => "2026-11-26T12:00:00.000Z",
  };

  const { record, done } = await startLesson(deps, { id: "00000000000b", learner: "Salem", level: "junior", project: { source, spec } });
  assert.equal(record.lesson.bugId, projectBugId("shop"));
  assert.equal(record.root, source.root, "the lesson reads the project itself");
  assert.equal(record.baseCommit, source.baseCommit);
  await answer(deps, record, { kind: "guess", picked: 0 });
  await done;
  assert.equal(record.lesson.run?.status, "ready", JSON.stringify(record.lesson.run));
  if (record.lesson.state === "your-turn") await answer(deps, record, { kind: "exercise", picked: record.lesson.exercise!.correct });
  await answer(deps, record, { kind: "understand", picked: record.lesson.understand!.correct });
  await answer(deps, record, { kind: "approve" });
  assert.equal(record.lesson.state, "done");
  // The real run's proposal is kept whole, so the finished lesson can go to the Implement page as that very proposal.
  assert.deepEqual(Object.keys(record.change!.proposal ?? {}).sort(), ["change.patch", "handoff.md", "result.json", "review.md", "spec.json"]);
  assert.equal(record.change!.proposal!["change.patch"], record.change!.patch);
  const result = JSON.parse(lessonProposalFiles(record)["result.json"]!);
  assert.deepEqual([result.status, result.base, result.baseCommit], ["ready", "main", source.baseCommit], "ready, into the lesson's branch, from its commit");
  assert.equal(result.contract.passed, true, "the run's own contract checks, not a summary of them");

  assert.equal(copies, 0, "no copy was made");
  assert.deepEqual(
    implemented.map((a) => [a.root, a.baseCommit]),
    [[source.root, source.baseCommit]],
    "the crew worked on the project at its base",
  );
  const sent = JSON.stringify(requests);
  assert.ok(!sent.includes("edited, never saved"), "no model saw the edit that was never saved");
  assert.ok(!sent.includes("do-not-read"), "no model saw the untracked .env");
  assert.deepEqual(snapshot(repo), before, "every file of the project, .git included, is as it was");
});

test("a lesson from one of DevCrew's pull requests reads its branch from DevCrew's own copy; the project's folder is only read", async () => {
  // The project, its "GitHub" (a local bare repository standing in for its origin) and a DevCrew pull request on it.
  const GITHUB_URL = "https://github.com/acme/shop.git";
  const world = mkdtempSync(path.join(tmpdir(), "devcrew-lesson-pr-"));
  folders.push(world);
  const bare = path.join(world, "github.git");
  git(world, "init", "-q", "--bare", "-b", "main", bare);
  const repo = makeProject();
  git(repo, "push", "-q", bare, "main");
  git(repo, "remote", "add", "origin", GITHUB_URL);
  const prClone = path.join(world, "pr");
  git(world, "clone", "-q", bare, prClone);
  const branch = "devcrew/charge-the-full-price-20261128-1344";
  git(prClone, "checkout", "-q", "-b", branch);
  writeFileSync(path.join(prClone, "src/checkout.js"), CHECKOUT.replace("return 100;", "return coupon ? 90 : 100;"));
  git(prClone, "add", "-A");
  git(prClone, "commit", "-q", "-m", "Charge the full price");
  git(prClone, "push", "-q", "origin", branch);
  const head = git(prClone, "rev-parse", "HEAD");
  const before = snapshot(repo);
  const copies = path.join(world, "copies");
  const fetchPr: FetchPrBranch = (root, b) => fetchPrBranch(root, b, { dir: copies, fetchUrl: (url) => (url === GITHUB_URL ? bare : url) });

  const source = await projectSource(projectFinder(repo), { project: "shop", branch, ticket: "No test checks the discount." }, fetchPr);
  assert.equal(source.branch, branch);
  assert.equal(source.baseCommit, head, "the pull request as it is on GitHub now");
  assert.ok(source.root.startsWith(copies), "read from DevCrew's own copy, not the project's folder");
  assert.match((await baseFileReader(source.root, source.baseCommit)("src/checkout.js") as { text: string }).text, /coupon \? 90 : 100/, "the pull request's change is there");
  assert.deepEqual(snapshot(repo), before, "the project's folder, .git included, is as it was");
  assert.throws(() => git(repo, "rev-parse", "--verify", `refs/heads/${branch}`), "the branch was not fetched into the project");

  // Without a way to read pull requests, or for one that is not on GitHub, it is refused in plain words.
  await assert.rejects(projectSource(projectFinder(repo), { project: "shop", branch, ticket: "x" }), (e: unknown) => e instanceof SourceError && /branch of a pull request/.test((e as Error).message));
  await assert.rejects(
    projectSource(projectFinder(repo), { project: "shop", branch: "devcrew/no-such-pr-20261128-0000", ticket: "x" }, fetchPr),
    (e: unknown) => e instanceof SourceError && /Fetching devcrew\/no-such-pr-20261128-0000/.test((e as Error).message),
  );
});
