// The project's way, item W8: the review's style check. Plain code compares a change's new lines with the habits a
// person approved, one note per file and habit, kept apart from the reviewers' issues.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { ProjectProfile } from "./conventions.ts";
import type { Db } from "./db.ts";
import { type Change, parseDiff } from "./diff.ts";
import type { WayRule } from "./project-way.ts";
import { runReview, styleNotes } from "./review.ts";

const habit = (language: "typescript" | "csharp", name: string, value: string, text: string): WayRule => ({
  key: `habit:${language}:${name}:${value}`,
  group: "formatting",
  text,
  source: { kind: "counted" },
  examples: [],
  habit: { language, name, value },
});
const TWO_SPACES = habit("typescript", "indentation", "2 spaces", "TypeScript files are indented with 2 spaces.");

/** A diff that adds a whole new file. */
const newFile = (path: string, lines: string[]) =>
  parseDiff(`diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`);

const fourSpaces = [
  "export function total(items: Item[]): number {",
  "    let sum = 0",
  "    for (const item of items) {",
  "        sum += item.price",
  "        if (item.free) {",
  "            sum -= item.price",
  "        }",
  "    }",
  "    return sum",
  "}",
];

test("W8: a 4-space new file in a project with 2 spaces approved is raised once, not once per line", () => {
  const notes = styleNotes(newFile("src/total.ts", fourSpaces), [TWO_SPACES]);
  assert.deepEqual(notes, [{ file: "src/total.ts", habit: "indentation", says: "its new lines are indented with 4 spaces", rule: "TypeScript files are indented with 2 spaces." }]);
  assert.deepEqual(styleNotes(newFile("src/total.ts", fourSpaces.map((l) => l.replace(/^( +)/, (m) => " ".repeat(m.length / 2)))), [TWO_SPACES]), [], "the same code in 2 spaces raises nothing");
  assert.deepEqual(styleNotes(newFile("src/Total.cs", fourSpaces), [TWO_SPACES]), [], "a TypeScript habit says nothing about C#");
  assert.deepEqual(styleNotes(newFile("src/total.ts", fourSpaces.slice(0, 3)), [TWO_SPACES]), [], "too few new lines to tell: nothing");
});

test("W8: a new kebab-case file where PascalCase names are approved is raised; quotes, semicolons and long lines too", () => {
  const pascal = habit("csharp", "fileNames", "PascalCase", "C# files are named in PascalCase.");
  assert.deepEqual(styleNotes(newFile("Shop.Core/order-service.cs", ["public class OrderService { }"]), [pascal]).map((n) => n.says), ["the new file is named in kebab-case"]);
  assert.deepEqual(styleNotes(newFile("Shop.Core/OrderService.cs", ["public class OrderService { }"]), [pascal]), []);

  const rules = [
    habit("typescript", "quotes", "single", "TypeScript strings use single quotes."),
    habit("typescript", "semicolons", "no", "TypeScript statements do not end with a semicolon."),
    habit("typescript", "lineLength", "40", "TypeScript lines stay within 40 characters."),
  ];
  const notes = styleNotes(newFile("src/a.ts", ['import { a } from "./a";', 'const b = "x";', 'const c = "a much longer string than forty characters";']), rules);
  assert.deepEqual(notes.map((n) => [n.habit, n.says]), [
    ["quotes", "3 new strings use double quotes"],
    ["semicolons", "3 new statements end with a semicolon"],
    ["lineLength", "1 new line is longer than 40 characters"],
  ]);
  assert.deepEqual(styleNotes(newFile("src/a.ts", ["import { a } from './a'", "const b = 'x'"]), rules), [], "written the project's way: nothing");
});

const profile: ProjectProfile = {
  commit: "abc",
  habits: [{ language: "typescript", files: 20, indentation: { value: "2 spaces", top: "2 spaces", share: 0.99, counted: 400 } }],
  settings: { files: [], values: [], disagreements: [] },
  rulesFiles: [],
  areas: [],
};

async function review(decided: unknown[]) {
  const db = {
    query: async (sql: string) => {
      if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent: 0 }] };
      if (sql.startsWith("SELECT conventions, conventions_reading FROM repos")) return { rows: [{ conventions: profile, conventions_reading: null }] };
      if (sql.startsWith("SELECT key, decision, rule, decided_by, decided_at FROM convention_decisions")) return { rows: decided };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Db;
  const callModel: CallModel = async () => ({ text: '{"findings": []}', inputTokens: 1000, outputTokens: 50, costUsd: 0.01, apiDurationMs: 10 });
  const files = newFile("src/total.ts", fourSpaces);
  const change: Change = { repoRoot: "/nowhere", base: "main", head: "feature", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBase: "a".repeat(40), files, skipped: [], added: 10, deleted: 0 };
  return runReview({ db, config: parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" }), callModel, project: "shop", skipLog: true }, change);
}

test("W8: the review checks only approved habits: suggested raises nothing; approved writes one note under Style, apart from the issues", async () => {
  const suggested = await review([]);
  assert.deepEqual(suggested.style, [], "2 spaces is only a suggestion: not checked");
  assert.doesNotMatch(suggested.markdown, /## Style/);

  const approved = await review([{ key: "habit:typescript:indentation:2 spaces", decision: "approved", rule: TWO_SPACES, decided_by: "owner", decided_at: new Date() }]);
  assert.equal(approved.style.length, 1);
  assert.match(approved.markdown, /## Style\n\nSmall notes from plain code, not counted above[^\n]*\n\n- `src\/total\.ts`: its new lines are indented with 4 spaces\. Approved: TypeScript files are indented with 2 spaces\.\n/);
  assert.deepEqual(approved.synthesis.issues, [], "a style note is not an issue");
  assert.deepEqual(approved.synthesis.counts, suggested.synthesis.counts, "and changes no count");
  assert.match(approved.markdown, /^# Review: `feature` into `main`\n\n\*\*Nothing worth raising\.\*\*/, "the verdict is the reviewers'");

  const rejected = await review([{ key: "habit:typescript:indentation:2 spaces", decision: "rejected", rule: TWO_SPACES, decided_by: "owner", decided_at: new Date() }]);
  assert.deepEqual(rejected.style, [], "a rejected habit is never checked");
});
