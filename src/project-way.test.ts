// The project's way, item W6: a person approves or rejects each suggestion; decisions hold across readings; the crew
// gets the approved rules only.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LanguageHabits, ProjectProfile } from "./conventions.ts";
import { ruleKey, type ReadingRecord, type SuggestedRule } from "./conventions-reader.ts";
import type { Db } from "./db.ts";
import { approvedRules, approveGroup, decide, projectWay, suggestionsFrom, UnknownRule } from "./project-way.ts";

const habit = <V extends string>(value: V | "mixed", top: V, share = 0.98) => ({ value, top, share, counted: 200 });

function typescript(indentation: "2 spaces" | "4 spaces"): LanguageHabits {
  return {
    language: "typescript",
    files: 40,
    indentation: habit(indentation, indentation),
    quotes: habit<"single" | "double">("mixed", "single", 0.6),
    semicolons: habit<"yes" | "no">("no", "no", 0.95),
    fileNames: habit<"kebab-case">("kebab-case", "kebab-case", 1),
    tests: { files: 12, place: habit<"beside the code">("beside the code", "beside the code", 1), naming: habit("*.test.ts", "*.test.ts", 1) },
  };
}

const profile = (indentation: "2 spaces" | "4 spaces" = "2 spaces"): ProjectProfile => ({
  commit: "abc1234",
  habits: [typescript(indentation)],
  settings: {
    files: [{ path: ".editorconfig", tool: "EditorConfig" }],
    values: [
      { language: "typescript", habit: "lineLength", value: "100", from: ".editorconfig:10" },
      { language: "typescript", habit: "semicolons", value: "no", from: ".prettierrc:3" },
      { language: "typescript", habit: "strict", value: "on", from: "tsconfig.json:4" },
    ],
    disagreements: [],
  },
  rulesFiles: [],
  areas: [],
});

const rule = (sentence: string, line = 2): SuggestedRule => ({ topic: "wiring", rule: sentence, appliesTo: "src/**", examples: [{ path: "src/app.ts", line }] });
const reading = (rules: SuggestedRule[], readAt = "2026-12-02T10:00:00.000Z"): ReadingRecord => ({
  reading: { fingerprint: "f", commit: "abc1234", model: "m", readAt, rules, dropped: {}, costUsd: 0.1, sample: [] },
  notRead: null,
});

/** The repos row and the decisions table, in memory. */
function store(initial: { profile: ProjectProfile | null; record: ReadingRecord | null }) {
  const state = { ...initial, decisions: new Map<string, { key: string; decision: string; rule: unknown; decided_by: string; decided_at: Date }>() };
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT conventions, conventions_reading FROM repos")) return { rows: [{ conventions: state.profile, conventions_reading: state.record }] };
      if (sql.startsWith("SELECT key, decision, rule, decided_by, decided_at FROM convention_decisions")) return { rows: [...state.decisions.values()] };
      if (sql.startsWith("INSERT INTO convention_decisions")) {
        const [, key, decision, rule, who] = params as [string, string, string, string, string];
        state.decisions.set(key, { key, decision, rule: JSON.parse(rule), decided_by: who, decided_at: new Date("2026-12-02T12:00:00Z") });
        return { rows: [] };
      }
      throw new Error(`The stand-in does not know this query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Db;
  return { db, state };
}

const SENTENCE = "Each route file has a register…Routes(app, db) function that src/app.ts calls.";

test("W6: the suggestions are the counted habits (never a mixed one), the settings' values (which win), and the reader's rules", () => {
  const all = suggestionsFrom(profile(), reading([rule(SENTENCE)]));
  assert.deepEqual(all.map((r) => [r.group, r.text, r.source.kind]), [
    ["formatting", "TypeScript files are indented with 2 spaces.", "counted"],
    ["formatting", "TypeScript lines stay within 100 characters.", "settings"],
    ["formatting", "TypeScript statements do not end with a semicolon.", "settings"],
    ["naming", "TypeScript files are named in kebab-case.", "counted"],
    ["wiring", SENTENCE, "code"],
    ["tests", "TypeScript test files are named *.test.ts.", "counted"],
    ["tests", "TypeScript tests sit beside the code.", "counted"],
    ["language features", "TypeScript is checked with strict mode on.", "settings"],
  ]);
  const semicolons = all.find((r) => r.key === "habit:typescript:semicolons:no")!;
  assert.deepEqual(semicolons.source, { kind: "settings", from: ".prettierrc:3" }, "the tool's own setting wins over the count");
  assert.ok(!all.some((r) => r.key.startsWith("habit:typescript:quotes")), "quotes are mixed (60%): not suggested");
  assert.deepEqual(all.find((r) => r.key === ruleKey(SENTENCE))!.examples, [{ path: "src/app.ts", line: 2 }]);
  assert.deepEqual(suggestionsFrom(null, null), [], "a project never measured has nothing to suggest");
});

test("W6: a decision is kept across a reading with the same rule, and the approved rule shows the latest examples", async () => {
  const s = store({ profile: profile(), record: reading([rule(SENTENCE, 2)]) });
  await decide(s.db, "shop", ruleKey(SENTENCE), "approved", "owner");
  s.state.record = reading([rule(`  ${SENTENCE.replace(" ", "  ")} `, 7)], "2026-12-03T10:00:00.000Z");
  const way = await projectWay(s.db, "shop");
  assert.ok(!way.toCheck.some((r) => r.key === ruleKey(SENTENCE)), "not asked again");
  const kept = way.approved.find((r) => r.key === ruleKey(SENTENCE))!;
  assert.equal(kept.seen, true);
  assert.deepEqual(kept.examples, [{ path: "src/app.ts", line: 7 }], "the same sentence, read again with other spaces, is the same rule");
  assert.equal(kept.by, "owner");
  assert.equal(way.readAt, "2026-12-03T10:00:00.000Z");
});

test("W6: a changed habit is suggested anew, and the old approved one is kept and marked no longer seen", async () => {
  const s = store({ profile: profile("4 spaces"), record: null });
  await decide(s.db, "shop", "habit:typescript:indentation:4 spaces", "approved", "github:7");
  s.state.profile = profile("2 spaces");
  const way = await projectWay(s.db, "shop");
  assert.ok(way.toCheck.some((r) => r.key === "habit:typescript:indentation:2 spaces"), "2 spaces is a new suggestion");
  const old = way.approved.find((r) => r.key === "habit:typescript:indentation:4 spaces")!;
  assert.equal(old.seen, false, "no longer seen");
  assert.equal(old.text, "TypeScript files are indented with 4 spaces.", "kept as it was when decided");
  assert.equal(old.by, "github:7");
});

test("W6: the crew's approved rules hold no suggestion waiting and nothing rejected; a person can change their mind", async () => {
  const s = store({ profile: profile(), record: reading([rule(SENTENCE), rule("Services return a Result instead of throwing.")]) });
  await decide(s.db, "shop", ruleKey(SENTENCE), "rejected", "owner");
  await decide(s.db, "shop", "habit:typescript:indentation:2 spaces", "approved", "owner");
  const approved = await approvedRules(s.db, "shop");
  assert.deepEqual(approved.map((r) => r.key), ["habit:typescript:indentation:2 spaces"]);
  const way = await projectWay(s.db, "shop");
  assert.deepEqual(way.rejected.map((r) => r.text), [SENTENCE]);
  assert.ok(way.toCheck.some((r) => r.text === "Services return a Result instead of throwing."), "still waiting, and not the crew's");
  // Changed mind: the rejected rule approved, from the Rejected tab.
  await decide(s.db, "shop", ruleKey(SENTENCE), "approved", "owner");
  assert.deepEqual((await approvedRules(s.db, "shop")).map((r) => r.text).sort(), [SENTENCE, "TypeScript files are indented with 2 spaces."].sort());
  await assert.rejects(decide(s.db, "shop", "habit:typescript:indentation:8 spaces", "approved", "owner"), UnknownRule);
});

test("W6: Approve all in this group approves that group's waiting suggestions only", async () => {
  const s = store({ profile: profile(), record: reading([rule(SENTENCE)]) });
  await decide(s.db, "shop", "habit:typescript:lineLength:100", "rejected", "owner");
  const way = await approveGroup(s.db, "shop", "formatting", "owner");
  assert.deepEqual(way.approved.map((r) => r.key), ["habit:typescript:indentation:2 spaces", "habit:typescript:semicolons:no"]);
  assert.deepEqual(way.rejected.map((r) => r.key), ["habit:typescript:lineLength:100"], "a rejected one stays rejected");
  assert.ok(way.toCheck.every((r) => r.group !== "formatting"));
  assert.ok(way.toCheck.some((r) => r.group === "wiring"), "other groups still wait");
});
