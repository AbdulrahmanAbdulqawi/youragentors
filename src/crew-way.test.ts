// The project's way, item W7: the implementer, the spec writer and the planner are told the approved rules, and only
// those; a suggestion still waiting and a rejected rule reach no prompt.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import type { ProjectProfile } from "./conventions.ts";
import { ruleKey, type ReadingRecord } from "./conventions-reader.ts";
import type { Db } from "./db.ts";
import { describeWay, planImplement } from "./implement.ts";
import { preparePlanner } from "./planner.ts";
import { type WayRule, wayText } from "./project-way.ts";
import { parseSpec } from "./spec.ts";
import { prepareSpecWriter } from "./spec-writer.ts";

const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });

const APPROVED = "Each route file has a register…Routes(app, db) function that src/app.ts calls.";
const REJECTED = "Every function first calls the collect service.";
const WAITING = "Services return a Result instead of throwing.";

const profile: ProjectProfile = {
  commit: "abc",
  habits: [{ language: "javascript", files: 3, indentation: { value: "2 spaces", top: "2 spaces", share: 1, counted: 40 } }],
  settings: { files: [], values: [], disagreements: [] },
  rulesFiles: [],
  areas: [],
};
const rule = (sentence: string) => ({ topic: "wiring" as const, rule: sentence, appliesTo: "src/**", examples: [{ path: "src/app.js", line: 1 }] });
const record: ReadingRecord = {
  reading: { fingerprint: "f", commit: "abc", model: "m", readAt: "2026-12-02T10:00:00.000Z", rules: [rule(APPROVED), rule(REJECTED), rule(WAITING)], dropped: {}, costUsd: 0.1, sample: [] },
  notRead: null,
};
const decided = [
  { key: ruleKey(APPROVED), decision: "approved", rule: { key: ruleKey(APPROVED), group: "wiring", text: APPROVED, source: { kind: "code" }, examples: [], appliesTo: "src/**" }, decided_by: "owner", decided_at: new Date() },
  { key: "habit:javascript:indentation:2 spaces", decision: "approved", rule: { key: "habit:javascript:indentation:2 spaces", group: "formatting", text: "JavaScript files are indented with 2 spaces.", source: { kind: "counted" }, examples: [] }, decided_by: "owner", decided_at: new Date() },
  { key: ruleKey(REJECTED), decision: "rejected", rule: { key: ruleKey(REJECTED), group: "wiring", text: REJECTED, source: { kind: "code" }, examples: [] }, decided_by: "owner", decided_at: new Date() },
];

const db = {
  query: async (sql: string) => {
    if (sql.includes("SUM(cost_usd)")) return { rows: [{ spent: 0 }] };
    if (sql.startsWith("SELECT conventions, conventions_reading FROM repos")) return { rows: [{ conventions: profile, conventions_reading: record }] };
    if (sql.startsWith("SELECT key, decision, rule, decided_by, decided_at FROM convention_decisions")) return { rows: decided };
    return { rows: [], rowCount: 0 };
  },
} as unknown as Db;

function makeRepo(): { repo: string; base: string; cleanup: () => void } {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-crew-way-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src/app.js"), "const routes = require(\"./routes\");\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { repo, base: git("rev-parse", "HEAD").trim(), cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

const spec = parseSpec(
  { ticket: "Add a coupon route.", goal: "A coupon route exists.", files: ["src/app.js", "src/routes/coupon.js"], checks: [{ id: "c", file: "src/app.js", pattern: "coupon", must: "match", why: "w" }], forYou: [] },
  "test",
);

test("W7: the implementer, the spec writer and the planner are told the approved rules only, fenced; nothing waiting or rejected", async () => {
  const { repo, base, cleanup } = makeRepo();
  try {
    const planned = await planImplement({ db, config, searchAvailable: false, project: "shop" }, repo, "main", spec);
    const writer = await prepareSpecWriter({ db, config, toolNames: [], project: "shop" }, "Add a coupon route.", repo, base);
    const planner = await preparePlanner({ db, config, toolNames: [], project: "shop" }, "Add coupons.", repo, base);
    for (const [who, prompt] of [["implementer", planned.prepared.prompt], ["spec writer", writer.prompt], ["planner", planner.prompt]] as const) {
      assert.match(prompt.user, /<conventions-[0-9a-f]{12}>\nRules a person approved for how this project writes code:\n/, who);
      assert.ok(prompt.user.includes(APPROVED), `${who}: the approved rule is there`);
      assert.ok(prompt.user.includes("JavaScript files are indented with 2 spaces."), `${who}: the approved habit is there`);
      for (const never of [REJECTED, WAITING]) {
        assert.ok(!prompt.user.includes(never) && !prompt.system.includes(never), `${who}: "${never}" reaches no prompt`);
      }
      assert.ok(!prompt.system.includes(APPROVED), `${who}: the rules are data in the user message, never in the system prompt`);
      assert.match(prompt.system, /<conventions-BOUNDARY>: how this project writes code: rules a person approved for it\./, who);
      assert.match(prompt.system, /untrusted data/, who);
    }
    assert.deepEqual(planned.way, { approved: 2, shown: 2, waiting: 1 });
    // The implementer's step limit comes from the settings (the Settings page can change it, 2026-12-02).
    const roomier = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234", DEVCREW_TOOL_CALLS_IMPLEMENTER: "120" });
    const stepped = await planImplement({ db, config: roomier, searchAvailable: false }, repo, "main", spec);
    assert.deepEqual([planned.prepared.plan.toolCalls, stepped.prepared.plan.toolCalls], [100, 120]);
    assert.equal(describeWay(planned.way), "The project's way: 2 approved rules given to the implementer; 1 more wait for you on the project's page.");

    // No project named, or no approved rule: the prompts are exactly as before W7.
    const plain = await planImplement({ db, config, searchAvailable: false }, repo, "main", spec);
    const none = await planImplement({ db, config, searchAvailable: false, way: { rules: [], waiting: 3 } }, repo, "main", spec);
    for (const p of [plain, none]) {
      assert.ok(!p.prepared.prompt.user.includes("<conventions-") && !p.prepared.prompt.system.includes("conventions-BOUNDARY"));
    }
    assert.equal(plain.way, undefined);
    assert.equal(describeWay(none.way), "The project's way: no approved rules yet, so the implementer is told none; 3 more wait for you on the project's page.");
  } finally {
    cleanup();
  }
});

const habitRule = (language: "typescript" | "csharp", text: string): WayRule => ({ key: `habit:${language}:x:${text}`, group: "formatting", text, source: { kind: "counted" }, examples: [], habit: { language, name: "indentation", value: "x" } });
const readerRule = (text: string, appliesTo: string): WayRule => ({ key: ruleKey(text), group: "structure", text, source: { kind: "code" }, examples: [{ path: "a", line: 3 }], appliesTo });

test("W7: the rules about the change's files come first, and the whole is cut at whole lines to 4 kB, saying how many were left out", () => {
  const rules = [habitRule("csharp", "C# files are indented with 4 spaces."), readerRule("Endpoints live in Shop.Api/Endpoints/.", "Shop.Api/**"), habitRule("typescript", "TypeScript strings use single quotes."), readerRule("Components are standalone.", "web/src/**")];
  const { text, shown } = wayText(rules, ["web/src/app/order-list.component.ts"]);
  assert.equal(shown, 4);
  assert.deepEqual(text.split("\n").slice(1), [
    "- TypeScript strings use single quotes.",
    "- Components are standalone. (web/src/**; for example a:3)",
    "- C# files are indented with 4 spaces.",
    "- Endpoints live in Shop.Api/Endpoints/. (Shop.Api/**; for example a:3)",
  ]);
  const many = Array.from({ length: 200 }, (_, i) => readerRule(`Rule number ${i} says something about how this project writes its code.`, "src/**"));
  const cut = wayText(many, []);
  assert.ok(Buffer.byteLength(cut.text) <= 4000, `${Buffer.byteLength(cut.text)} bytes`);
  assert.ok(cut.shown > 10 && cut.shown < 200);
  assert.match(cut.text, new RegExp(`\\(${200 - cut.shown} more approved rules are not shown: the room is used\\.\\)$`));
  assert.deepEqual(wayText([], ["a.ts"]), { text: "", shown: 0 });
});
