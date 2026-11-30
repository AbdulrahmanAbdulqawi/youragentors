// Mentor v2, item N3: the plan inside a project lesson. The spec writer drafts it from the task, the lesson waits for
// the learner's OK, and nothing runs before that OK.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { CallModel, ModelRequest } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { fakeRuns } from "./fake-runs.ts";
import {
  carryOn,
  changeTheTask,
  type ImplementArgs,
  type ImplementRun,
  lessonCapUsd,
  type LessonRunDeps,
  okThePlan,
  specWriterForLessons,
  startProjectLesson,
  TEACHER_RESERVE_USD,
  type WritePlanArgs,
  type WrittenPlan,
} from "./lesson-run.ts";
import { projectSource, type ProjectSource } from "./lesson-source.ts";
import { parseSpec, type Spec } from "./spec.ts";

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
}

const TICKET = "Checkout crashes on an unknown coupon code.";

async function project(): Promise<ProjectSource> {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-lesson-plan-"));
  folders.push(repo);
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src/checkout.js"), "function total() {\n  return 100;\n}\nmodule.exports = { total };\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return projectSource(async (name) => (name === "shop" ? repo : undefined), { project: "shop", branch: "main", ticket: TICKET });
}

/** A plan as the spec writer drafts it, with entries no spec may hold (CI, environment, lock file) among its files. */
const drafted = (decisions: unknown[] = []) => ({
  spec: {
    title: "Charge the full price for an unknown coupon",
    goal: "Charge the full price when the code is unknown.",
    files: [".github/workflows/ci.yml", ".env", "package-lock.json", "src/checkout.js", "test/checkout.test.js"],
    checks: [{ id: "test-calls-total", file: "test/checkout.test.js", pattern: "total\\(", must: "match", why: "a test calls total" }],
    forYou: ["A known code still gives the discount."],
    decisions,
  },
  notes: "Checked where total is defined.",
});

/** The spec writer (a reply costing $0.05) and the teacher's calls, one fake model. */
function model(decisions: unknown[] = []) {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async (request) => {
    requests.push(request);
    const usage = { inputTokens: 300, outputTokens: 80, apiDurationMs: 300, costUsd: 0.01 };
    const s = request.system;
    if (/You are the spec writer/.test(s)) return { ...usage, costUsd: 0.05, text: JSON.stringify(drafted(decisions)) };
    const text = s.includes("Explain the task")
      ? '{"explanation": "الزبون يكتب رمز خصم غلط والموقع يطيح."}'
      : s.includes("guess where the problem is")
        ? '{"question": "وين المشكلة؟", "options": ["في حساب المجموع", "في لون الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
        : s.includes("Explain this stage")
          ? '{"explanation": "الفريق خلّص هذي الخطوة."}'
          : s.includes("checks the learner understood")
            ? '{"question": "ليش كان الموقع يطيح؟", "options": ["رمز غلط كان يرمي خطأ", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
            : '{"explanation": "فكّر مرة ثانية."}';
    return { ...usage, text };
  };
  return { callModel, requests };
}

const ready: ImplementRun = { status: "ready", headline: "Ready for you to look at.", reasons: [], patch: "+fixed", review: "No problems found.", costUsd: 0.2 };

/** Lesson deps with the real spec writer on a fake model, and a fake implement run that records each call. */
function setup(options: { lessonUsd?: string; projectLessonUsd?: string; decisions?: unknown[]; writePlan?: (args: WritePlanArgs) => Promise<WrittenPlan> } = {}) {
  const config = parseConfig({
    ANTHROPIC_API_KEY: "sk-ant-test-000000001234",
    ...(options.lessonUsd ? { DEVCREW_MAX_USD_PER_LESSON: options.lessonUsd } : {}),
    ...(options.projectLessonUsd ? { DEVCREW_MAX_USD_PER_PROJECT_LESSON: options.projectLessonUsd } : {}),
  });
  const { answer } = fakeRuns();
  const db = { query: async (sql: string, params?: unknown[]) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : (answer(sql, params) ?? { rows: [], rowCount: 0 })) } as unknown as Db;
  const { callModel, requests } = model(options.decisions);
  const implemented: ImplementArgs[] = [];
  const plans: WritePlanArgs[] = [];
  const writer = options.writePlan ?? specWriterForLessons({ db, config, callModel });
  const deps: LessonRunDeps = {
    teach: { db, config, callModel, order: (n) => [...Array(n).keys()] },
    writePlan: (args) => {
      plans.push(args);
      return writer(args);
    },
    bugs: [],
    copy: async () => {
      throw new Error("a project lesson never makes a copy");
    },
    readBase: async () => undefined,
    implement: async (args) => {
      implemented.push(args);
      return ready;
    },
    save: async () => {},
    now: () => "2026-11-26T12:00:00.000Z",
  };
  return { deps, requests, implemented, plans, config };
}

/** Starts a project lesson and waits until its plan is shown (or the lesson has stopped). */
const start = async (deps: LessonRunDeps) => {
  const { record, done } = await startProjectLesson(deps, { id: "00000000000c", learner: "Salem", level: "junior", source: await project() });
  assert.notEqual(record.lesson.state, "draft", "the record comes back at once, already writing its plan or past it");
  await done;
  return record;
};

test("the spec writer drafts the plan from the fenced task, at the lesson's cost, and nothing runs before the OK", async () => {
  const { deps, requests, implemented, config } = setup();
  const record = await start(deps);
  assert.equal(record.lesson.state, "plan-to-check");

  // The plan the learner checks: CI, environment and lock files taken out, and said so.
  const plan = record.lesson.projectPlan!;
  assert.deepEqual(plan.files, ["src/checkout.js", "test/checkout.test.js"]);
  assert.deepEqual(
    plan.removed.map((r) => r.entry),
    [".github/workflows/ci.yml", ".env", "package-lock.json"],
  );
  assert.equal(plan.goal, "Charge the full price when the code is unknown.");
  assert.deepEqual(plan.checks, ["a test calls total"]);

  // The task is fenced in the user message, never in the system prompt.
  const writer = requests.find((r) => /You are the spec writer/.test(r.system))!;
  assert.ok(!writer.system.includes(TICKET), "the task is not in the system prompt");
  assert.match(writer.user, new RegExp(`<ticket-([0-9a-f]{12})>[\\s\\S]*${TICKET.replace(/\./g, "\\.")}[\\s\\S]*</ticket-\\1>`), "the task is fenced");

  // The plan's cost is the lesson's, and its cap is what the lesson has left after the teacher's reserve.
  assert.ok(Math.abs(record.spentUsd - 0.05) < 1e-9, `the plan's $0.05 is counted in the lesson: ${record.spentUsd}`);
  assert.ok(writer.maxUsd! <= config.budget.maxUsdPerProjectLesson - TEACHER_RESERVE_USD + 1e-9, `capped by the lesson: ${writer.maxUsd}`);

  // The draft keeps its "draft" line, which parseSpec refuses: no run can be built from it.
  assert.throws(() => parseSpec(JSON.parse(record.project!.draft!), "the draft"), /still a draft/);
  assert.equal(record.project!.spec, undefined);

  // Nothing runs before the OK, not even when a restart tries to carry the lesson on.
  await carryOn(deps, record);
  assert.equal(record.lesson.state, "plan-to-check");
  assert.equal(implemented.length, 0, "no implement run before the OK");
  assert.ok(!requests.some((r) => /Explain the task|guess where the problem is/.test(r.system)), "not even the teacher's plan");
});

test("the OK removes the draft line on the server, and only then the teacher plans and the crew starts", async () => {
  const { deps, implemented } = setup();
  const record = await start(deps);
  const { done } = await okThePlan(deps, record);
  assert.equal(record.lesson.state, "guessing", "the learner guesses while the crew works");
  assert.equal(record.lesson.planOkAt, "2026-11-26T12:00:00.000Z");
  await done;
  assert.equal(implemented.length, 1);
  const spec: Spec = implemented[0]!.spec;
  assert.ok(!("draft" in spec), "the crew got the plan without its draft line");
  assert.equal(spec.ticket, TICKET, "with the task exactly as typed");
  assert.deepEqual(spec.files, ["src/checkout.js", "test/checkout.test.js"]);
  assert.equal(implemented[0]!.root, record.project!.source.root);
  await assert.rejects(okThePlan(deps, record), /no plan waiting/, "a second OK is refused");
});

test("a plan with open questions is OK'd only with an answer to each", async () => {
  const question = { question: "Which time zone decides that the day is over?", why: "It moves the cut-off.", options: ["Amsterdam", "The visitor's"] };
  const { deps, implemented } = setup({ decisions: [question] });
  const record = await start(deps);
  assert.deepEqual(record.lesson.projectPlan!.decisions, [{ question: question.question, options: question.options }]);
  await assert.rejects(okThePlan(deps, record), /Answer each of the plan's 1 question/);
  await assert.rejects(okThePlan(deps, record, ["  "]), /Answer the plan's question 1/);
  assert.equal(record.lesson.state, "plan-to-check");
  assert.equal(implemented.length, 0);
  const { done } = await okThePlan(deps, record, ["Amsterdam"]);
  await done;
  assert.equal(implemented[0]!.spec.decisions![0]!.answer, "Amsterdam");
});

test("changing the task goes back to draft with the task kept; a new task gets a new plan; not after the OK", async () => {
  const { deps, plans, implemented } = setup();
  const record = await start(deps);
  await changeTheTask(deps, record);
  assert.equal(record.lesson.state, "draft");
  assert.equal(record.project!.source.ticket, TICKET, "the task is kept, to be edited");
  assert.equal(record.lesson.projectPlan, undefined);
  assert.equal(record.project!.draft, undefined);

  // Back from a new plan to draft, then a new task: a new plan, drafted from it.
  const again = await start(deps);
  await (await changeTheTask(deps, again, "  Checkout crashes on an empty coupon code.  ")).done;
  assert.equal(again.lesson.state, "plan-to-check");
  assert.equal(plans.at(-1)!.ticket, "Checkout crashes on an empty coupon code.");
  assert.equal(implemented.length, 0);
  await assert.rejects(changeTheTask(deps, again, " "), /Write the task first/);

  const { done } = await okThePlan(deps, again);
  await done;
  await assert.rejects(changeTheTask(deps, again), /Cannot change the task/);
});

test("a project lesson plans its spec writer, implement run and review from its own cap, not the practice one", async () => {
  const { deps, implemented, plans, config } = setup({ lessonUsd: "1", projectLessonUsd: "3" });
  assert.equal(lessonCapUsd(config, { project: undefined }), 1, "a practice lesson keeps its cap");
  const record = await start(deps);
  assert.equal(lessonCapUsd(config, record), 3);
  assert.ok(Math.abs(plans[0]!.capUsd - (3 - TEACHER_RESERVE_USD)) < 1e-9, `the plan may use the project cap's room: ${plans[0]!.capUsd}`);
  // Spent when the run starts: the plan ($0.05), then the teacher's plan and guess ($0.01 each).
  const spentAtRun = record.spentUsd + 0.02;
  const { done } = await okThePlan(deps, record);
  await done;
  // The implement run (the implementer and its review together) gets the project cap less the reserve and what is spent:
  // far more than the $1.00 practice cap could give it.
  assert.ok(Math.abs(implemented[0]!.capUsd - (3 - TEACHER_RESERVE_USD - spentAtRun)) < 1e-9, `the run's cap: ${implemented[0]!.capUsd}`);
  assert.ok(implemented[0]!.capUsd > 1, "more than the whole practice cap");
});

test("a lesson whose money cannot pay for a plan stops before the spec writer is asked", async () => {
  const { deps, plans, requests } = setup({ projectLessonUsd: String(TEACHER_RESERVE_USD) });
  const record = await start(deps);
  assert.equal(record.lesson.state, "stopped");
  assert.match(record.lesson.stopReason!, /فلوس الدرس/);
  assert.equal(record.lesson.stopKind, "money", "the page offers to raise the limit");
  assert.equal(plans.length, 0);
  assert.equal(requests.length, 0);
});

test("a draft the spec writer gets wrong stops the lesson in plain words, and nothing runs", async () => {
  const { deps, implemented } = setup({
    writePlan: async () => {
      throw new Error("the draft spec is not a valid spec");
    },
  });
  const record = await start(deps);
  assert.equal(record.lesson.state, "stopped");
  assert.match(record.lesson.stopReason!, /ما قدر يكتب خطة/);
  assert.equal(record.lesson.stopKind, "plan", "the page asks for a clearer task");
  assert.equal(implemented.length, 0);
});
