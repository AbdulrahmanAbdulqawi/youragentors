import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { createLearnApi, type LessonView } from "./learn-api.ts";
import { answerGuess, newLesson, planned, runStarted } from "./lesson.ts";
import type { ImplementArgs, ImplementRun, WritePlanArgs } from "./lesson-run.ts";
import { OWNER } from "./people.ts";
import { loadPracticeBugs, readFix } from "./practice.ts";
import { type PrBranchOptions } from "./pr-branch.ts";
import { listProposals, readProposal } from "./proposals.ts";
import { HIDDEN_LINE } from "./teacher.ts";

const dir = mkdtempSync(path.join(tmpdir(), "devcrew-learn-api-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });
const db = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;
const teacher: CallModel = async (request) => ({
  text: request.system.includes("checks the learner understood")
    ? '{"question": "ليش؟", "options": ["التاريخ بصيغة غلط", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
    : request.system.includes("Make the exercise")
      ? JSON.stringify({ line: 'assert.equal(booking.date, "2026-11-24");', options: ['assert.equal(booking.date, "2026-11-24");', "a", "b"], correct: 0 })
      : '{"explanation": "شرح قصير."}',
  inputTokens: 1,
  outputTokens: 1,
  costUsd: 0.01,
  apiDurationMs: 1,
});

test("a lesson cut off in its run by a restart carries on when the screen starts again, in the same copy", async () => {
  const lessonsDir = path.join(dir, "lessons");
  mkdirSync(lessonsDir, { recursive: true });
  const at = new Date().toISOString();
  const guess = { question: "وين؟", options: ["في التاريخ", "في الزر", "في الإنترنت"], correct: 0, why: "شرح." };
  const lesson = answerGuess(runStarted(planned(newLesson("abcdef012345", "Salem", "beginner", "booking-date", at), "شرح.", guess)), 0, at);
  // As the job store left it when the screen stopped: still running, mid-run, with its copy made.
  writeFileSync(
    path.join(lessonsDir, "abcdef012345.json"),
    JSON.stringify({ id: "abcdef012345", state: "running", message: "watching", startedAt: at, record: { lesson, spentUsd: 0.05, root: "/the-copy", baseCommit: "base" } }),
  );
  const files = await readFix((await loadPracticeBugs()).find((b) => b.id === "booking-date")!);
  const runs: ImplementArgs[] = [];
  const api = createLearnApi({
    db,
    config: () => config,
    callModelFor: () => teacher,
    readJson: async () => ({}),
    isMine: async () => true,
    lessonsDir,
    practiceCopies: path.join(dir, "practice"),
    implement: async (args) => {
      runs.push(args);
      return { status: "ready", headline: "Ready.", reasons: [], patch: "+x", files, costUsd: 0.1 };
    },
  });
  await api.ready;
  const getLesson = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons/abcdef012345"))!;
  let view = (await getLesson.run("/api/learn/lessons/abcdef012345".match(getLesson.pattern)!, {} as never, new URL("http://x"), OWNER)) as LessonView;
  for (let i = 0; i < 100 && view.state === "watching"; i++) {
    await new Promise((r) => setTimeout(r, 10));
    view = (await getLesson.run("/api/learn/lessons/abcdef012345".match(getLesson.pattern)!, {} as never, new URL("http://x"), OWNER)) as LessonView;
  }
  assert.equal(runs.length, 1, "the run carried on by itself");
  assert.equal(runs[0]!.lessonId, "abcdef012345", "under the lesson's own key, so it picks up its saved steps");
  assert.equal(runs[0]!.root, "/the-copy", "in the copy it had, not a new one");
  assert.equal(view.state, "your-turn");
});

test("an unknown lesson is a 404, and lessons are listed by learner", async () => {
  const api = createLearnApi({ db, config: () => config, callModelFor: () => teacher, readJson: async () => ({}),
    isMine: async () => true, lessonsDir: path.join(dir, "none"), practiceCopies: path.join(dir, "p2") });
  await api.ready;
  const getLesson = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons/000000000000"))!;
  await assert.rejects(getLesson.run("/api/learn/lessons/000000000000".match(getLesson.pattern)!, {} as never, new URL("http://x"), OWNER), (e: Error & { status?: number }) => e.status === 404);
  const list = api.routes.find((r) => r.method === "GET" && r.pattern.test("/api/learn/lessons"))!;
  assert.deepEqual(await list.run(["/api/learn/lessons"] as unknown as RegExpMatchArray, {} as never, new URL("http://x/api/learn/lessons?learner=Nobody"), OWNER), { lessons: [] });
});

// Mentor v2, item N6: lessons on your own project through the API, and the code panel. Each refusal is held on the
// server: a project not on the Projects page, the crew's change before the guess, any crew work before the plan's OK,
// a file outside the change or a path out of the project, and approve before a right answer.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
}

const CHECKOUT = 'function total() {\n  throw new Error("Unknown coupon");\n}\nmodule.exports = { total };\n';
const NEW_CHECKOUT = "function total() {\n  return 100;\n}\nmodule.exports = { total };\n";
const NEW_TEST = 'test("an unknown code charges the full price", () => {\n  assert.equal(total(), 100);\n});\n';
const TASK = "Checkout crashes on an unknown coupon code.";
const PATCH = [
  "diff --git a/src/checkout.js b/src/checkout.js",
  "--- a/src/checkout.js",
  "+++ b/src/checkout.js",
  "@@ -1,3 +1,3 @@",
  " function total() {",
  '-  throw new Error("Unknown coupon");',
  "+  return 100;",
  " }",
  "diff --git a/test/checkout.test.js b/test/checkout.test.js",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/test/checkout.test.js",
  "@@ -0,0 +1,3 @@",
  '+test("an unknown code charges the full price", () => {',
  "+  assert.equal(total(), 100);",
  "+});",
  "",
].join("\n");

/** A project on the Projects page, with two branches, as the `repos` table and git hold it. */
function makeShop(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-learn-shop-"));
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src/checkout.js"), CHECKOUT);
  writeFileSync(path.join(repo, "README.md"), "# Shop\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "branch", "feature/discounts");
  return repo;
}
const shop = makeShop();
after(() => rmSync(shop, { recursive: true, force: true }));

const shopDb = {
  query: async (sql: string, params?: unknown[]) => {
    if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent: 0 }] };
    if (sql.includes("SELECT root FROM repos WHERE name")) return params?.[0] === "shop" ? { rows: [{ root: shop }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes("SELECT name, root FROM repos")) return { rows: [{ name: "shop", root: shop }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  },
} as unknown as Db;

/** A teacher that answers every kind of call well, the right option first. */
const wholeTeacher: CallModel = async (request) => {
  const s = request.system;
  const text = s.includes("guess where the problem is")
    ? '{"question": "وين المشكلة؟", "options": ["في حساب المجموع", "في الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
    : s.includes("Make the exercise")
      ? JSON.stringify({ line: "assert.equal(total(), 100);", options: ["assert.equal(total(), 100);", "assert.equal(total(), 0);", "assert.ok(true);"], correct: 0 })
      : s.includes("checks the learner understood")
        ? '{"question": "وش غيّر الإصلاح؟", "options": ["صار يحسب المجموع", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
        : '{"explanation": "شرح قصير."}';
  return { text, inputTokens: 1, outputTokens: 1, costUsd: 0.01, apiDurationMs: 1 };
};

let apis = 0;
function shopApi(options: { implement?: (args: ImplementArgs) => Promise<ImplementRun>; proposalsDir?: string; prBranches?: PrBranchOptions } = {}) {
  const plans: WritePlanArgs[] = [];
  const runs: ImplementArgs[] = [];
  const spec = {
    title: "Charge the full price for an unknown coupon",
    goal: "Charge the full price when the code is unknown.",
    files: ["src/checkout.js", "test/checkout.test.js"],
    checks: [{ id: "test-calls-total", file: "test/checkout.test.js", pattern: "total\\(", must: "match" as const, why: "a test calls total" }],
    forYou: ["A known code still gives the discount."],
  };
  const api = createLearnApi({
    db: shopDb,
    config: () => config,
    callModelFor: () => wholeTeacher,
    readJson: async (request) => request as Record<string, unknown>,
    isMine: async () => true,
    lessonsDir: path.join(dir, `shop-lessons-${++apis}`),
    practiceCopies: path.join(dir, "shop-practice"),
    proposalsDir: options.proposalsDir ?? path.join(dir, `shop-proposals-${apis}`),
    ...(options.prBranches ? { prBranchesFor: async () => options.prBranches } : {}),
    writePlan: async (args) => {
      plans.push(args);
      return { spec: { ...spec, ticket: args.ticket }, draftText: JSON.stringify({ draft: "read and OK this plan first", ...spec, ticket: args.ticket }), notes: "", removed: [], costUsd: 0.05 };
    },
    implement: async (args) => {
      runs.push(args);
      if (options.implement) return options.implement(args);
      return {
        status: "ready",
        headline: "Ready.",
        reasons: [],
        patch: PATCH,
        files: new Map([["src/checkout.js", NEW_CHECKOUT], ["test/checkout.test.js", NEW_TEST]]),
        review: "No problems found.",
        costUsd: 0.2,
      };
    },
  });
  /** Calls one route as the screen would: method, path with its query, and the JSON body. */
  const call = async (method: "GET" | "POST", where: string, body: Record<string, unknown> = {}) => {
    const url = new URL(`http://x${where}`);
    const route = api.routes.find((r) => r.method === method && r.pattern.test(url.pathname));
    assert.ok(route, `a route for ${method} ${url.pathname}`);
    return (await route.run(url.pathname.match(route.pattern)!, body as never, url, OWNER)) as Record<string, unknown> & LessonView;
  };
  /** Waits until the lesson has left the given states. */
  const settled = async (id: string, passing: string[]) => {
    let view = await call("GET", `/api/learn/lessons/${id}`);
    for (let i = 0; i < 200 && passing.includes(view.state); i++) {
      await new Promise((r) => setTimeout(r, 5));
      view = await call("GET", `/api/learn/lessons/${id}`);
    }
    return view;
  };
  return { call, settled, plans, runs };
}

const refused = (promise: Promise<unknown>, status: number, message?: RegExp) =>
  assert.rejects(promise, (e: Error & { status?: number }) => e.status === status && (!message || message.test(e.message)));

const startShop = { learner: "Salem", level: "junior", project: "shop", branch: "main", ticket: TASK };

test("the learning API lists the Projects page's projects with their branches, and the cap for a lesson on one", async () => {
  const { call } = shopApi();
  const listed = await call("GET", "/api/learn/projects");
  const projects = listed.projects as { name: string; branches: string[] }[];
  assert.deepEqual(projects.map((p) => p.name), ["shop"]);
  assert.deepEqual([...projects[0]!.branches].sort(), ["feature/discounts", "main"]);
  assert.equal(listed.capUsd, 5);
});

test("a project lesson is refused for a project not on the Projects page, a missing or bad branch and an empty task", async () => {
  const { call, plans } = shopApi();
  await refused(call("POST", "/api/learn/lessons", { ...startShop, project: "nope" }), 400, /no project called "nope" on the Projects page/);
  await refused(call("POST", "/api/learn/lessons", { ...startShop, branch: "no-such-branch" }), 400, /no branch called/);
  await refused(call("POST", "/api/learn/lessons", { ...startShop, branch: "../main" }), 400, /not a branch name/);
  await refused(call("POST", "/api/learn/lessons", { ...startShop, ticket: "  " }), 400, /Write the task first/);
  assert.equal(plans.length, 0, "nothing was drafted");
});

test("a project lesson end to end: no crew work before the OK, no change before the guess, the code panel's limits, no approve before a right answer", async () => {
  const { call, settled, runs } = shopApi();
  const begun = await call("POST", "/api/learn/lessons", startShop);
  assert.ok(["writing-plan", "plan-to-check"].includes(begun.state), begun.state);
  assert.deepEqual(begun.project, { name: "shop", branch: "main", commit: git(shop, "rev-parse", "main"), ticket: TASK });
  assert.equal(begun.capUsd, 5);
  const id = begun.id;
  const plan = await settled(id, ["writing-plan"]);
  assert.equal(plan.state, "plan-to-check");
  assert.deepEqual(plan.projectPlan?.files, ["src/checkout.js", "test/checkout.test.js"]);

  // Before the OK: no crew work, no answer, no approve; the code panel lists the project and the plan's files only.
  await refused(call("POST", `/api/learn/lessons/${id}/guess`, { picked: 0 }), 409);
  await refused(call("POST", `/api/learn/lessons/${id}/approve`), 409);
  const before = await call("GET", `/api/learn/lessons/${id}/code`);
  assert.deepEqual([...(before.files as string[])].sort(), ["README.md", "src/checkout.js"]);
  assert.deepEqual(before.allowed, ["src/checkout.js", "test/checkout.test.js"]);
  assert.deepEqual(before.inPlan, ["src/checkout.js"], "the files at the base the plan lets the crew change");
  assert.equal(before.changed, undefined);
  assert.equal(runs.length, 0, "no implement run before the OK");

  // The OK starts the crew. Its change exists then, but nothing of it is shown before the guess.
  await refused(call("POST", `/api/learn/lessons/${id}/plan-ok`, { answers: "yes" }), 400);
  const ok = await call("POST", `/api/learn/lessons/${id}/plan-ok`, {});
  assert.equal(ok.state, "guessing");
  for (let i = 0; i < 200 && runs.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.root, shop, "the crew read the project itself");
  assert.equal(runs[0]!.project, "shop", "named, so its test boxes run on the change");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await call("GET", `/api/learn/lessons/${id}/code`)).changed, undefined, "no change before the guess");
  await refused(call("GET", `/api/learn/lessons/${id}/code?file=src/checkout.js`), 409, /Guess first/);
  await refused(call("POST", `/api/learn/lessons/${id}/approve`), 409);

  // After the guess: the change by file, and each changed file before and after; nothing else.
  await call("POST", `/api/learn/lessons/${id}/guess`, { picked: 0 });
  const afterRun = await settled(id, ["guessing", "watching"]);
  assert.ok(["your-turn", "checking"].includes(afterRun.state), afterRun.state);
  const code = await call("GET", `/api/learn/lessons/${id}/code`);
  assert.deepEqual((code.changed as { file: string }[]).map((c) => c.file), ["src/checkout.js", "test/checkout.test.js"]);
  assert.match((code.changed as { diff: string }[])[0]!.diff, /^\+ {2}return 100;$/m);
  const one = await call("GET", `/api/learn/lessons/${id}/code?file=src/checkout.js`);
  assert.deepEqual([one.before, one.after], [CHECKOUT, NEW_CHECKOUT]);
  assert.equal((await call("GET", `/api/learn/lessons/${id}/code?file=test/checkout.test.js`)).before, null, "a new file had no before");
  await refused(call("GET", `/api/learn/lessons/${id}/code?file=README.md`), 403, /only shows the files the crew changed/);
  for (const bad of ["../secret.txt", "src/../../secret.txt", "/etc/passwd", "C:/Windows/win.ini", "src\\checkout.js"]) {
    await refused(call("GET", `/api/learn/lessons/${id}/code?file=${encodeURIComponent(bad)}`), 400);
  }

  // No approve before a right answer to the understanding question. The options come shuffled: pick them by their text.
  if (afterRun.state === "your-turn") {
    await call("POST", `/api/learn/lessons/${id}/exercise`, { picked: afterRun.exercise!.options.indexOf("assert.equal(total(), 100);") });
  }
  const checking = await call("GET", `/api/learn/lessons/${id}`);
  assert.equal(checking.state, "checking");
  await refused(call("POST", `/api/learn/lessons/${id}/approve`), 409);
  await call("POST", `/api/learn/lessons/${id}/understand`, { picked: checking.understand!.options.indexOf("الزر") });
  await refused(call("POST", `/api/learn/lessons/${id}/approve`), 409, /understanding question correctly/);
  await call("POST", `/api/learn/lessons/${id}/understand`, { picked: checking.understand!.options.indexOf("صار يحسب المجموع") });
  const done = await call("POST", `/api/learn/lessons/${id}/approve`);
  assert.equal(done.state, "done");
  assert.deepEqual(done.knownParts, [{ folder: "src", lessons: 1 }, { folder: "test", lessons: 1 }], "the parts of the project met in approved lessons");
});

test("while the exercise is open, the code panel shows its hidden line as the marker, in the diff and the file; after it, the line", async () => {
  const { call, settled } = shopApi();
  const { id } = await call("POST", "/api/learn/lessons", startShop);
  await settled(id, ["writing-plan"]);
  await call("POST", `/api/learn/lessons/${id}/plan-ok`, {});
  await call("POST", `/api/learn/lessons/${id}/guess`, { picked: 0 });
  const turn = await settled(id, ["guessing", "watching"]);
  assert.equal(turn.state, "your-turn");
  const answer = "assert.equal(total(), 100);";
  const testDiff = async () => ((await call("GET", `/api/learn/lessons/${id}/code`)).changed as { file: string; diff: string }[]).find((c) => c.file === "test/checkout.test.js")!.diff;
  const testAfter = async () => (await call("GET", `/api/learn/lessons/${id}/code?file=test/checkout.test.js`)).after as string;

  assert.ok(!(await testDiff()).includes(answer), "the diff does not give the answer away");
  assert.match(await testDiff(), new RegExp(`^\\+ {2}${HIDDEN_LINE.replace(/[?*/]/g, "\\$&")}$`, "m"), "the marker, with its mark and indent");
  assert.ok(!(await testAfter()).includes(answer), "the file does not give the answer away");
  assert.ok((await testAfter()).includes(`  ${HIDDEN_LINE}`));
  // The fix's own file is shown as it is: only the exercise's line is hidden.
  assert.equal((await call("GET", `/api/learn/lessons/${id}/code?file=src/checkout.js`)).after, NEW_CHECKOUT);

  // One wrong answer: still open, still hidden. The second ends the exercise, and the line is shown.
  const wrong = turn.exercise!.options.findIndex((o) => o !== answer);
  await call("POST", `/api/learn/lessons/${id}/exercise`, { picked: wrong });
  assert.ok(!(await testAfter()).includes(answer));
  await call("POST", `/api/learn/lessons/${id}/exercise`, { picked: wrong });
  assert.ok((await testDiff()).includes(`+  ${answer}`));
  assert.equal(await testAfter(), NEW_TEST);
});

test("a lesson whose run fails in the system stops with that kind, says so in plain words, and is never approved", async () => {
  const { call, settled } = shopApi({ implement: async () => { throw new Error("the disk is full"); } });
  const { id } = await call("POST", "/api/learn/lessons", startShop);
  await settled(id, ["writing-plan"]);
  await call("POST", `/api/learn/lessons/${id}/plan-ok`, {});
  const ended = await settled(id, ["planned", "guessing", "watching"]);
  assert.deepEqual([ended.state, ended.stopKind], ["stopped", "error"]);
  assert.match(ended.stopReason!, /خطأ في النظام/);
  assert.ok(!ended.stopReason!.includes("disk"), "the system's own error stays in the log");
  await refused(call("POST", `/api/learn/lessons/${id}/approve`), 409);
});

test("changing a project lesson's task: an empty one refused, a new one drafted into a new plan, or back to draft", async () => {
  const { call, settled, plans, runs } = shopApi();
  const { id } = await call("POST", "/api/learn/lessons", startShop);
  await settled(id, ["writing-plan"]);
  await refused(call("POST", `/api/learn/lessons/${id}/change-task`, { ticket: "  " }), 400, /Write the task first/);
  await refused(call("POST", `/api/learn/lessons/${id}/change-task`, { ticket: 7 }), 400);
  const changed = await call("POST", `/api/learn/lessons/${id}/change-task`, { ticket: "Checkout crashes on an empty coupon code." });
  assert.equal(changed.project?.ticket, "Checkout crashes on an empty coupon code.");
  assert.equal((await settled(id, ["writing-plan"])).state, "plan-to-check");
  assert.equal(plans.at(-1)!.ticket, "Checkout crashes on an empty coupon code.");
  // Back to draft with the task kept: nothing to OK until a plan is drafted again.
  const back = await call("POST", `/api/learn/lessons/${id}/change-task`, {});
  assert.equal(back.state, "draft");
  await refused(call("POST", `/api/learn/lessons/${id}/plan-ok`, {}), 409);
  assert.equal(runs.length, 0);
});

test("a finished lesson on a project goes to the Implement page as its run's proposal, once, and only once it is finished", async () => {
  const proposalsDir = path.join(dir, "sent-proposals");
  const kept = {
    "spec.json": "{}\n",
    "handoff.md": "# Handoff from the implementer\n\nI made an unknown code charge the full price.\n",
    "result.json": `${JSON.stringify({ status: "ready", headline: "Ready: all 1 checks pass.", repoRoot: shop, base: "0".repeat(40), baseCommit: "0".repeat(40), edits: { files: ["src/checkout.js", "test/checkout.test.js"], outside: [] } })}\n`,
    "change.patch": PATCH,
    "review.md": "# Review: no problems\n",
  };
  const { call, settled } = shopApi({
    proposalsDir,
    implement: async () => ({
      status: "ready",
      headline: "Ready.",
      reasons: [],
      patch: PATCH,
      files: new Map([["src/checkout.js", NEW_CHECKOUT], ["test/checkout.test.js", NEW_TEST]]),
      review: "No problems found.",
      proposal: kept,
      costUsd: 0.2,
    }),
  });
  const send = (id: string) => call("POST", `/api/learn/lessons/${id}/send`);
  const { id } = await call("POST", "/api/learn/lessons", startShop);
  await settled(id, ["writing-plan"]);
  await refused(send(id), 409, /approve the change first/);
  await call("POST", `/api/learn/lessons/${id}/plan-ok`, {});
  await call("POST", `/api/learn/lessons/${id}/guess`, { picked: 0 });
  const turn = await settled(id, ["guessing", "watching"]);
  await refused(send(id), 409, /approve the change first/);
  if (turn.state === "your-turn") await call("POST", `/api/learn/lessons/${id}/exercise`, { picked: turn.exercise!.options.indexOf("assert.equal(total(), 100);") });
  const checking = await call("GET", `/api/learn/lessons/${id}`);
  await call("POST", `/api/learn/lessons/${id}/understand`, { picked: checking.understand!.options.indexOf("صار يحسب المجموع") });
  await refused(send(id), 409, /approve the change first/);
  const done = await call("POST", `/api/learn/lessons/${id}/approve`);
  assert.equal(done.state, "done");
  assert.equal(done.proposal, undefined, "approving sends nothing");
  assert.deepEqual(await listProposals(proposalsDir), []);

  const sent = await send(id);
  assert.match(sent.proposal!.id, new RegExp(`^shop-${git(shop, "rev-parse", "--short=7", "main")}-`));
  assert.equal((await call("GET", `/api/learn/lessons/${id}`)).proposal?.id, sent.proposal!.id, "kept on the lesson");
  const proposal = await readProposal(proposalsDir, sent.proposal!.id);
  assert.equal(proposal.status, "ready");
  assert.equal(proposal.base, "main", "into the lesson's branch");
  assert.equal(proposal.baseCommit, git(shop, "rev-parse", "main"));
  assert.equal(proposal.patch, PATCH);
  assert.equal(proposal.handoff, "I made an unknown code charge the full price.", "the run's own handoff, kept with the lesson");

  await refused(send(id), 409, /already a proposal on the Implement page/);
  assert.equal((await listProposals(proposalsDir)).length, 1, "one lesson, one proposal");
  assert.equal(git(shop, "status", "--porcelain"), "", "the project itself was not touched");
});

test("a lesson from a point of a DevCrew pull request's review starts on that pull request's branch, and its change goes back into it", async () => {
  // "GitHub" for the shop: a local bare repository standing in for its origin, with a DevCrew pull request on it.
  const GITHUB_URL = "https://github.com/acme/shop.git";
  const world = mkdtempSync(path.join(tmpdir(), "devcrew-learn-pr-"));
  after(() => rmSync(world, { recursive: true, force: true }));
  const bare = path.join(world, "github.git");
  git(world, "init", "-q", "--bare", "-b", "main", bare);
  git(shop, "push", "-q", bare, "main");
  if (!git(shop, "remote").split("\n").includes("origin")) git(shop, "remote", "add", "origin", GITHUB_URL);
  const prClone = path.join(world, "pr");
  git(world, "clone", "-q", bare, prClone);
  const branch = "devcrew/charge-the-full-price-20261128-1344";
  git(prClone, "checkout", "-q", "-b", branch);
  writeFileSync(path.join(prClone, "src/checkout.js"), NEW_CHECKOUT);
  git(prClone, "add", "-A");
  git(prClone, "commit", "-q", "-m", "Charge the full price");
  git(prClone, "push", "-q", "origin", branch);
  const head = git(prClone, "rev-parse", "HEAD");
  const copies = path.join(world, "copies");
  const proposalsDir = path.join(world, "proposals");

  const { call, settled, runs } = shopApi({ proposalsDir, prBranches: { dir: copies, fetchUrl: (url) => (url === GITHUB_URL ? bare : url) } });
  const begun = await call("POST", "/api/learn/lessons", { ...startShop, branch, ticket: "No test checks that an unknown code charges the full price." });
  assert.deepEqual([begun.project?.branch, begun.project?.commit], [branch, head], "the pull request's branch, as it is on GitHub");
  const { id } = begun;
  await settled(id, ["writing-plan"]);
  await call("POST", `/api/learn/lessons/${id}/plan-ok`, {});
  await call("POST", `/api/learn/lessons/${id}/guess`, { picked: 0 });
  const turn = await settled(id, ["guessing", "watching"]);
  assert.ok(runs[0]!.root.startsWith(copies), "the crew read DevCrew's copy, not the shop's folder");
  assert.equal(runs[0]!.baseCommit, head);
  if (turn.state === "your-turn") await call("POST", `/api/learn/lessons/${id}/exercise`, { picked: turn.exercise!.options.indexOf("assert.equal(total(), 100);") });
  const checking = await call("GET", `/api/learn/lessons/${id}`);
  await call("POST", `/api/learn/lessons/${id}/understand`, { picked: checking.understand!.options.indexOf("صار يحسب المجموع") });
  await call("POST", `/api/learn/lessons/${id}/approve`);
  const sent = await call("POST", `/api/learn/lessons/${id}/send`);
  const proposal = await readProposal(proposalsDir, sent.proposal!.id);
  assert.equal(proposal.base, branch, "its change goes into the pull request's branch: open-pr makes it a fix of that pull request");
  assert.equal(proposal.baseCommit, head);
  assert.throws(() => git(shop, "rev-parse", "--verify", `refs/heads/${branch}`), "the branch was never fetched into the shop's folder");
  assert.equal(git(shop, "status", "--porcelain"), "", "the shop's folder was not touched");
});
