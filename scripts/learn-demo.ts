// A demo of the learning section for checking its pages by eye (Mentor v2, item N7): the real screen, with a fake
// teacher, a fake plan writer and a fake crew, so a lesson can be walked from start to "تم" for $0 and in about a
// minute. Nothing here calls a model. It is a stub for checking the pages, not a way to run lessons: the real ones
// start with `node src/cli.ts serve`.
//
// The one project on its Projects page is DevCrew itself, read in place as a real project lesson reads its project
// (git objects at the branch's commit; nothing written there). Lessons and practice copies go under .cache/learn-demo/.
//
//   node scripts/learn-demo.ts        then open http://localhost:4411/#/learn
//
// How a project lesson ends is picked by a tag in its task (item N8): #plan-fails, #plan-money, #guess-money,
// #crew-money, #no-room, #crew-fails, #not-ready, #review-money, #teacher-fails or #system-error; with none it ends ready, with
// two review points. A practice lesson on "order-total" ends not ready.

import path from "node:path";
import type { CallModel } from "../src/agent.ts";
import { BudgetError } from "../src/budget.ts";
import { parseConfig } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { baseFileReader } from "../src/edits.ts";
import type { ReviewPoint } from "../src/lesson.ts";
import type { ImplementArgs, ImplementRun, WritePlanArgs, WrittenPlan } from "../src/lesson-run.ts";
import { loadPracticeBugs, readFix } from "../src/practice.ts";
import { serve } from "../src/web.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEMO = path.join(ROOT, ".cache", "learn-demo");
const PORT = "4411";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Projects page as the demo has it: DevCrew itself, under the name "devcrew". */
const db = {
  query: async (sql: string, params?: unknown[]) => {
    if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent: 0 }], rowCount: 1 };
    if (sql.includes("SELECT root FROM repos WHERE name")) return params?.[0] === "devcrew" ? { rows: [{ root: ROOT }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes("SELECT name, root FROM repos")) return { rows: [{ name: "devcrew", root: ROOT }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  },
  end: async () => {},
} as unknown as Db;

/** A teacher that answers each kind of call in plain Arabic, after a short pause, for $0.01 a call. */
const teacher: CallModel = async (request) => {
  await wait(400);
  const s = request.system;
  let text: string;
  if (s.includes("guess where the problem is") && request.user.includes("#guess-money")) throw new BudgetError("the lesson's money is used up");
  if (s.includes("checks the learner understood") && request.user.includes("#teacher-fails")) {
    return { text: "not a JSON reply", inputTokens: 1, outputTokens: 1, costUsd: 0.01, apiDurationMs: 400 };
  }
  if (s.includes("guess where the problem is")) {
    text = JSON.stringify({ question: "قبل ما نشوف شغل الفريق: وين تتوقع المشكلة؟", options: ["في الكود اللي يقرأ المدخل ويجهّزه", "في شكل الصفحة", "في سرعة الإنترنت"], correct: 0, why: "المشكلة تبدأ من المدخل: الكود يقبله مثل ما وصل بدون ما يرتّبه." });
  } else if (s.includes("Make the exercise")) {
    const line = request.user.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("assert")) ?? "assert.ok(true);";
    text = JSON.stringify({ line, options: [line, line.replace(/\);$/, ", undefined);"), "assert.ok(true);"].filter((o, i, all) => all.indexOf(o) === i).concat(["assert.fail();"]).slice(0, 3), correct: 0 });
  } else if (s.includes("checks the learner understood")) {
    text = JSON.stringify({ question: "إيش اللي غيّره الإصلاح بالضبط؟", options: ["صار الكود يرتّب المدخل قبل ما يستخدمه", "غيّر لون الزر", "خلّى الموقع أسرع"], correct: 0, why: "الإصلاح في المكان اللي يدخل منه الكلام، والاختبار الجديد يتأكد إنه ما يرجع." });
  } else if (request.user.includes("The stage: The implementer")) {
    text = JSON.stringify({ explanation: "المنفّذ مثل نجّار يقيس قبل ما يقص: قرأ الملفات المسموحة في الخطة أول، وبعدين غيّر سطر واحد وأضاف اختبار.", moment: { concept: "test", text: "الاختبار كود صغير يشغّل كودك ويتأكد من النتيجة. إذا رجعت المشكلة بعدين، الاختبار يفشل وينبّهك." } });
  } else {
    text = JSON.stringify({ explanation: "هذي خطوة تتأكد إن التعديل سليم قبل ما يوصل لك: الفحوصات تشغّل الكود، والمراجعون يقرؤون التعديل." });
  }
  return { text, inputTokens: 1, outputTokens: 1, costUsd: 0.01, apiDurationMs: 400 };
};

/** The demo's plan for any task on DevCrew: tidy the task's line ends in src/lesson-source.ts, with a new test. */
async function writePlan(args: WritePlanArgs): Promise<WrittenPlan> {
  await wait(2500);
  if (args.ticket.includes("#plan-money")) throw new BudgetError("the plan would cost more than the lesson has left");
  if (args.ticket.includes("#plan-fails")) throw new Error("the draft spec is not a valid spec: files is empty");
  args.onSpent(0.05);
  const spec = {
    ticket: args.ticket,
    title: "Tidy the spaces at the end of a task's lines",
    goal: "A task with spaces at the end of its lines is kept without them, so the plan quotes it as the learner meant it.",
    files: ["src/lesson-source.ts", "src/lesson-source.demo.test.ts"],
    checks: [{ id: "test-calls-checkTicket", file: "src/lesson-source.demo.test.ts", pattern: "checkTicket\\(", must: "match" as const, why: "A new test calls checkTicket with a task that has spaces at its line ends." }],
    forYou: ["A task without such spaces is kept exactly as it was typed."],
    decisions: [{ question: "Should a task that is only spaces still be refused?", options: ["Yes, refuse it as today", "No, accept it"], answer: "" }],
  };
  return {
    spec,
    draftText: JSON.stringify({ draft: "read and OK this plan first", ...spec }),
    notes: "Only the task's own text changes; nothing reads the project's working folder.",
    removed: [{ entry: ".github/workflows/ci.yml", reason: "CI files are never part of a lesson's plan." }],
    costUsd: 0.05,
  };
}

/** A whole-file unified diff of one file: enough for the code panel, which shows one hunk per file. */
function diffOf(file: string, before: string | undefined, after: string): string {
  const a = before === undefined ? [] : before.replace(/\n$/, "").split("\n");
  const b = after.replace(/\n$/, "").split("\n");
  // The longest common run of lines, so unchanged lines stay context lines.
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(` ${a[i++]}`);
      j++;
    } else if (j < b.length && (i >= a.length || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) lines.push(`+${b[j++]}`);
    else lines.push(`-${a[i++]}`);
  }
  const head = before === undefined ? ["new file mode 100644", "--- /dev/null"] : [`--- a/${file}`];
  return [`diff --git a/${file} b/${file}`, ...head, `+++ b/${file}`, `@@ -${a.length === 0 ? 0 : 1},${a.length} +1,${b.length} @@`, ...lines].join("\n");
}

/** A crew that says what it does, one line at a time, and ends ready: the practice bug's own fix, or the demo's change. */
async function implement(args: ImplementArgs): Promise<ImplementRun> {
  const read = baseFileReader(args.root, args.baseCommit);
  const baseText = async (file: string) => {
    const found = await read(file);
    return "text" in found ? found.text : undefined;
  };
  const files = new Map<string, string>();
  const bug = (await loadPracticeBugs()).find((b) => b.spec.files.every((f) => args.spec.files.includes(f)));
  if (bug) {
    for (const [file, text] of await readFix(bug)) files.set(file, text);
  } else {
    const source = (await baseText("src/lesson-source.ts")) ?? "";
    files.set("src/lesson-source.ts", source.replace('typeof ticket === "string" ? ticket.trim() : ""', 'typeof ticket === "string" ? ticket.replace(/[ \\t]+$/gm, "").trim() : ""'));
    files.set("src/lesson-source.demo.test.ts", [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { checkTicket } from "./lesson-source.ts";',
      "",
      'test("a task keeps no spaces at the end of its lines", () => {',
      '  assert.equal(checkTicket("Checkout crashes.   \\nOn every coupon.  "), "Checkout crashes.\\nOn every coupon.");',
      "});",
      "",
    ].join("\n"));
  }
  const say = async (text: string, stage = false) => {
    args.onActivity(stage ? { text, stage } : { text });
    await wait(700);
  };
  const [code, test] = [...files.keys()];
  const tag = (name: string) => args.spec.ticket.includes(`#${name}`);
  // Time to guess before the crew is done, as with a real run, so the endings after the guess can be seen too.
  await wait(8000);
  await say("The implementer is reading the project and writing the change.", true);
  if (tag("crew-money")) throw new BudgetError("the first turn alone would cost more than the run's allowance");
  if (tag("system-error")) throw new Error("the demo's crew fell over");
  if (tag("no-room")) {
    await say("The implementer is done: it changed nothing.");
    const handoff = `I am proposing no edits, because I could not see enough of the change to make it safely. The server part is clear: in ${code}, check the task's line ends before it is kept. The rest of the goal is in files I was only told about, not shown, and edits must quote existing text exactly.`;
    return { status: "not ready", headline: "Not ready: the implementer proposed no change; its handoff says why.", reasons: ["the implementer proposed no change; its handoff says why"], handoff, cannotRead: true, costUsd: 0.13 };
  }
  await say(`Read ${code}`);
  await say(`Searched the code for “trim” in ${path.posix.dirname(code!)}: 2 matching lines`);
  await say(`Changed ${code}`);
  await say(`Created ${test}`);
  await say(`The implementer is done: it changed ${files.size} files.`);
  await say("Putting the change in a copy of the project and running the code checks.", true);
  await say("Code checks: 1 of 1 passed.");
  args.onSpent(0.2);
  const patch = (await Promise.all([...files].map(async ([file, text]) => diffOf(file, await baseText(file), text)))).join("\n") + "\n";
  if (tag("crew-fails")) return { status: "failed", headline: "Failed: the implementer's call failed.", reasons: ["the implementer's call failed"], patch, files, costUsd: 0.2 };
  if (tag("review-money")) {
    const reasons = ["the proposal was not reviewed: the implementer used the whole allowance"];
    return { status: "not ready", headline: "Not ready: the proposal was not reviewed.", reasons, patch, files, costUsd: 0.2 };
  }
  const notReady = tag("not-ready") || bug?.id === "order-total";
  await say("The three reviewers are reading the change.", true);
  await say(notReady ? "The review is done: 1 must fix, 1 worth fixing, 0 minor." : "The review is done: 0 must fix, 1 worth fixing, 1 minor.");
  const points: ReviewPoint[] = [
    ...(notReady ? [{ severity: "blocker" as const, file: code!, line: 9, title: "An empty task now passes the check instead of being refused" }] : []),
    { severity: "should-fix", file: code!, line: 12, title: "Tabs at the end of a line are left in place" },
    ...(notReady ? [] : [{ severity: "nit" as const, file: test!, line: 5, title: "The test name could say which spaces it means" }]),
  ];
  if (notReady) {
    const reasons = [`blocker at ${code}:9: An empty task now passes the check instead of being refused`];
    return { status: "not ready", headline: "Not ready: 1 problem must be fixed after 3 rounds.", reasons, patch, files, review: "1 must fix.", points, costUsd: 0.2 };
  }
  return { status: "ready", headline: "Ready.", reasons: [], patch, files, review: "0 must fix, 1 worth fixing, 1 minor.", points, costUsd: 0.2 };
}

const { url } = await serve({
  db,
  config: parseConfig({ DATABASE_URL: "postgres://unused", DEVCREW_AUTH: "subscription", DEVCREW_WEB_PORT: PORT }),
  callModel: teacher,
  loadEmbedder: async () => {
    throw new Error("The learning demo has no index.");
  },
  staticDir: path.join(ROOT, "web"),
  jobsDir: path.join(DEMO, "jobs"),
  lessonsDir: path.join(DEMO, "lessons"),
  practiceCopies: path.join(DEMO, "practice"),
  lessonImplement: implement,
  lessonWritePlan: writePlan,
});
console.log(`SERVE_READY ${url}/#/learn (the learning demo: fake teacher, fake plan writer, fake crew; $0)`);
