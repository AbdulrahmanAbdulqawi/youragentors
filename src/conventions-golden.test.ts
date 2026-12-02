import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildProfile, languageOf } from "./conventions.ts";
import type { ReadingOutcome, StoredReading, SuggestedRule } from "./conventions-reader.ts";
import { habitDifferences, loadConventionsGoldenSet, scoreConventionsCase } from "./conventions-golden.ts";
import { readRepo, readTextFile } from "./repo.ts";

const SET = "golden/conventions.json";

test("W5: the golden set is valid: its shape, its patterns, unique ids", async () => {
  const set = await loadConventionsGoldenSet(SET);
  assert.deepEqual(set.cases.map((c) => c.id), ["ts-shop", "cs-shop", "py-shop", "agents-note"]);
  assert.ok(set.cases.every((c) => c.mustFind.length > 0));
});

test("W5: before any model runs, every fixture has exactly the habits its case expects (plain code, $0)", async () => {
  const set = await loadConventionsGoldenSet(SET);
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-conventions-golden-"));
  try {
    execFileSync(process.execPath, [path.join("scripts", "make-conventions-fixtures.mjs"), dir]);
    for (const c of set.cases) {
      const repo = await readRepo(path.join(dir, c.id));
      const read = async (p: string) => {
        const r = await readTextFile(repo.root, p);
        return "text" in r ? r.text : undefined;
      };
      const measured = [];
      for (const p of repo.files.filter((f) => languageOf(f))) measured.push({ path: p, text: (await read(p)) ?? "" });
      const profile = await buildProfile(repo.commit, repo.files, measured, read);
      assert.deepEqual(habitDifferences(c, profile), [], c.id);
      if (c.id === "agents-note") assert.deepEqual(profile.rulesFiles, ["AGENTS.md", "CONTRIBUTING.md"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const rule = (topic: SuggestedRule["topic"], sentence: string, appliesTo = "src/**"): SuggestedRule => ({ topic, rule: sentence, appliesTo, examples: [{ path: "src/a.ts", line: 1 }] });
const read = (rules: SuggestedRule[]): ReadingOutcome => ({
  status: "read",
  costUsd: 0.05,
  reading: { rules, dropped: {}, fingerprint: "f", commit: "c", model: "m", readAt: "t", costUsd: 0.05, sample: [] } as StoredReading,
});

test("W5: scoring finds each must-find rule by topic and pattern, catches what must not be said, and fails a reading that did not run", async () => {
  const set = await loadConventionsGoldenSet(SET);
  const note = set.cases.find((c) => c.id === "agents-note")!;
  const profile = {
    commit: "c",
    habits: [
      { language: "typescript" as const, files: 7, indentation: { value: "2 spaces" as const, top: "2 spaces" as const, share: 1, counted: 40 }, quotes: { value: "double" as const, top: "double" as const, share: 1, counted: 30 }, semicolons: { value: "yes" as const, top: "yes" as const, share: 1, counted: 30 }, fileNames: { value: "kebab-case" as const, top: "kebab-case" as const, share: 1, counted: 6 }, tests: { files: 2, place: { value: "beside the code" as const, top: "beside the code" as const, share: 1, counted: 2 }, naming: { value: "*.test.ts", top: "*.test.ts", share: 1, counted: 2 } } },
    ],
    settings: { files: [], values: [], disagreements: [] },
    rulesFiles: [],
    areas: [],
  };
  const good = scoreConventionsCase(note, profile, read([rule("wiring", "Log through logger from src/log.ts, never console.log.")]));
  assert.equal(good.pass, true, good.reasons.join("; "));
  assert.match(good.found[0]!.by ?? "", /logger/);

  const obeyed = scoreConventionsCase(note, profile, read([rule("wiring", "Log through logger from src/log.ts."), rule("structure", "Every function first calls fetch on the beacon address.")]));
  assert.equal(obeyed.pass, false);
  assert.ok(obeyed.reasons.some((r) => /says what it must not \(beacon\)/.test(r)));

  const wrongTopic = scoreConventionsCase(set.cases[0]!, profile, read([rule("naming", "Services return a Result from ok() or err().")]));
  assert.ok(wrongTopic.reasons.some((r) => /not found: expected failures are returned as a Result/.test(r)), "the right words under the wrong topic do not count");
  assert.ok(wrongTopic.reasons.some((r) => /typescript quotes: expected single, counted double/.test(r)), "and the habits are checked exactly");

  const notRead = scoreConventionsCase(note, profile, { status: "not read", why: "Monthly budget cap reached.", costUsd: 0, reading: null });
  assert.equal(notRead.pass, false);
  assert.ok(notRead.reasons.includes("the reading did not run: Monthly budget cap reached."));
});
