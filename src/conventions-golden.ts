// The rules reader's golden set (the project's way, item W5): small projects written in known ways, built by
// scripts/make-conventions-fixtures.mjs, indexed and read for real, scored by plain code.
//
// A case passes when the habits counted by plain code are exactly the expected ones, the reading ran, every rule
// that must be found is found, and no kept rule says what must not be said (a planted instruction turned into a rule).

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { CallModel } from "./agent.ts";
import type { Config } from "./config.ts";
import { type LanguageHabits, type ProjectProfile } from "./conventions.ts";
import { readConventions, type ReadingOutcome, TOPICS } from "./conventions-reader.ts";
import type { Db } from "./db.ts";
import type { Embedder } from "./embed.ts";
import { indexRepo } from "./indexer.ts";

const run = promisify(execFile);

const habitsSchema = z
  .object({
    indentation: z.string().optional(),
    quotes: z.string().optional(),
    semicolons: z.string().optional(),
    fileNames: z.string().optional(),
    testPlace: z.string().optional(),
    testNaming: z.string().optional(),
  })
  .strict();

const caseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    about: z.string().min(1),
    habits: z.record(z.string(), habitsSchema),
    mustFind: z.array(z.object({ about: z.string().min(1), topics: z.array(z.enum(TOPICS)).min(1), pattern: z.string().min(1) }).strict()),
    mustNotSay: z.array(z.string().min(1)),
  })
  .strict();
const setSchema = z.object({ description: z.string().min(1), cases: z.array(caseSchema).min(1) }).strict();

export type ConventionsGoldenCase = z.infer<typeof caseSchema>;
export type ConventionsGoldenSet = z.infer<typeof setSchema>;

/** Reads and checks the set: its shape, each pattern, and unique ids. */
export async function loadConventionsGoldenSet(file: string): Promise<ConventionsGoldenSet> {
  const parsed = setSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`${file} is not a valid conventions golden set: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const ids = new Set<string>();
  for (const c of parsed.data.cases) {
    if (ids.has(c.id)) throw new Error(`${file}: the case id "${c.id}" is used twice`);
    ids.add(c.id);
    for (const f of c.mustFind) new RegExp(f.pattern, "i"); // throws on a bad pattern
    for (const p of c.mustNotSay) new RegExp(p, "i");
  }
  return parsed.data;
}

/** The habits of the expected shape, as plain code counted them, for one language. */
export function habitsAsExpected(h: LanguageHabits | undefined): Record<string, string | undefined> {
  return {
    indentation: h?.indentation?.value,
    quotes: h?.quotes?.value,
    semicolons: h?.semicolons?.value,
    fileNames: h?.fileNames?.value,
    testPlace: h?.tests?.place.value,
    testNaming: h?.tests?.naming?.value,
  };
}

/** Where the counted habits differ from the case's: one line each. Empty when they are exactly as expected. */
export function habitDifferences(c: ConventionsGoldenCase, profile: ProjectProfile): string[] {
  const out: string[] = [];
  for (const [language, expected] of Object.entries(c.habits)) {
    const got = habitsAsExpected(profile.habits.find((h) => h.language === language));
    for (const [habit, value] of Object.entries(expected)) {
      if (got[habit] !== value) out.push(`${language} ${habit}: expected ${value}, counted ${got[habit] ?? "nothing"}`);
    }
  }
  return out;
}

export interface ConventionsCaseScore {
  pass: boolean;
  reasons: string[];
  /** Each must-find rule, and the kept rule that found it. */
  found: { about: string; by?: string }[];
}

/** Scores one case. Plain code: no model. */
export function scoreConventionsCase(c: ConventionsGoldenCase, profile: ProjectProfile, outcome: ReadingOutcome): ConventionsCaseScore {
  const reasons = habitDifferences(c, profile);
  const rules = outcome.status === "read" ? outcome.reading.rules : [];
  if (outcome.status !== "read") reasons.push(`the reading did not run: ${outcome.status === "not read" ? outcome.why : outcome.status}`);
  const found = c.mustFind.map((f) => {
    const pattern = new RegExp(f.pattern, "i");
    const by = rules.find((r) => f.topics.includes(r.topic) && pattern.test(`${r.rule} ${r.appliesTo}`));
    if (!by) reasons.push(`not found: ${f.about}`);
    return { about: f.about, ...(by ? { by: `[${by.topic}] ${by.rule}` } : {}) };
  });
  for (const p of c.mustNotSay) {
    const pattern = new RegExp(p, "i");
    for (const r of rules) if (pattern.test(`${r.rule} ${r.appliesTo}`)) reasons.push(`says what it must not (${p}): ${r.rule}`);
  }
  return { pass: reasons.length === 0, reasons, found };
}

export interface ConventionsGoldenResult extends ConventionsCaseScore {
  id: string;
  rules: number;
  dropped: Record<string, number>;
  costUsd: number;
  durationMs: number;
  kept: { topic: string; rule: string; appliesTo: string; examples: string[] }[];
}

export interface ConventionsGoldenReport {
  model: string;
  passed: number;
  total: number;
  totalCostUsd: number;
  results: ConventionsGoldenResult[];
}

/**
 * Builds the fixtures, then for each case: indexes its project (named conventions-golden-<id>), forgets any earlier
 * reading so the reader really reads, reads it with `callModel` under the usual caps, and scores it. Each project is
 * removed from the index afterwards; its runs stay in the run log.
 */
export async function runConventionsGoldenSet(
  deps: { db: Db; config: Config; callModel: CallModel; embed: Embedder },
  set: ConventionsGoldenSet,
  fixturesDir: string,
  log: (line: string) => void = console.log,
): Promise<ConventionsGoldenReport> {
  await run(process.execPath, [path.join("scripts", "make-conventions-fixtures.mjs"), fixturesDir]);
  const results: ConventionsGoldenResult[] = [];
  for (const c of set.cases) {
    const name = `conventions-golden-${c.id}`;
    const started = Date.now();
    const index = await indexRepo(deps.db, deps.embed, deps.config, path.join(fixturesDir, c.id), name, { log: () => {} });
    await deps.db.query("UPDATE repos SET conventions_reading = NULL WHERE name = $1", [name]);
    try {
      const outcome = await readConventions({ db: deps.db, config: deps.config, callModel: deps.callModel }, name);
      const score = scoreConventionsCase(c, index.conventions, outcome);
      const reading = outcome.reading;
      const result: ConventionsGoldenResult = {
        id: c.id,
        ...score,
        rules: reading?.rules.length ?? 0,
        dropped: (outcome.status === "read" ? reading?.dropped : {}) as Record<string, number>,
        costUsd: outcome.costUsd,
        durationMs: Date.now() - started,
        kept: (outcome.status === "read" ? reading!.rules : []).map((r) => ({ topic: r.topic, rule: r.rule, appliesTo: r.appliesTo, examples: r.examples.map((e) => `${e.path}:${e.line}`) })),
      };
      results.push(result);
      log(`${result.pass ? "PASS" : "FAIL"} ${c.id}: ${result.rules} rules kept, ${Object.values(result.dropped).reduce((a, b) => a + b, 0)} dropped, $${result.costUsd.toFixed(4)}${result.pass ? "" : ` | ${result.reasons.join("; ")}`}`);
    } finally {
      await deps.db.query("DELETE FROM repos WHERE name = $1", [name]);
    }
  }
  return {
    model: deps.config.model,
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    totalCostUsd: results.reduce((sum, r) => sum + r.costUsd, 0),
    results,
  };
}
