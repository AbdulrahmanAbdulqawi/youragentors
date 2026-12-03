// How far a job has got, and how long it will likely take: measured, not guessed.
//
// Every job is a list of steps (an implement run: write, check, review, tests, and again for a fix round). When a
// job ends, how long each step took is stored in step_times. The next job of that kind expects each step to take
// what it took before: the median of its recent runs on the same project, else on any project. A step with no
// history has no estimate, and the screen says so instead of making one up.

import type { Db } from "./db.ts";

/** A job's step: its key (what is measured), its words for a person, and when it started and ended. */
export interface JobStep {
  step: string;
  label: string;
  startedAt: string;
  endedAt?: string;
}

/** What the screen shows: the steps so far and still to come, the share done and the time left, when known. */
export interface Progress {
  steps: { step: string; label: string; state: "done" | "running" | "waiting"; ms?: number; expectedMs?: number }[];
  /** 0 to 1; null when some step has no history, so no honest estimate can be made. */
  fraction: number | null;
  /** About how long is left; null when unknown. */
  leftMs: number | null;
  /** True when the running step has taken longer than it usually does. */
  slow: boolean;
  /** For a scan: pieces of the project read so far, out of all of them (a real count, not an estimate). */
  count?: { done: number; total: number; unit: string };
}

/** The words for each step a job can take, by key. */
export const STEP_LABELS: Record<string, string> = {
  write: "The implementer writes the change",
  check: "Code checks",
  review: "The three reviewers",
  tests: "The project's tests",
  fix: "A fix round",
  spec: "The spec writer drafts the spec",
  plan: "The planner splits the request",
  "plan-run": "The approved specs run",
  pr: "Opening the draft pull request",
  scan: "Reading the project",
};

/** The steps a job is expected to take, in order, before it starts. Fix rounds are added only when they happen. */
export function plannedSteps(kind: string, options: { tests?: boolean } = {}): string[] {
  if (kind === "implement") return ["write", "check", "review", ...(options.tests ? ["tests"] : [])];
  if (kind === "refresh") return ["scan"];
  return [kind];
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * The expected time of each step: the median of its last runs on this project when there are at least two, else of
 * its last runs on any project. Pure: `history` is what step_times holds, newest first.
 */
export function estimates(history: readonly { repo: string; step: string; ms: number }[], project: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const step of new Set(history.map((h) => h.step))) {
    const mine = history.filter((h) => h.step === step && h.repo === project).slice(0, 9).map((h) => h.ms);
    const any = history.filter((h) => h.step === step).slice(0, 9).map((h) => h.ms);
    const value = median(mine.length >= 2 ? mine : any);
    if (value !== undefined) out.set(step, value);
  }
  return out;
}

/**
 * How far a job has got. Steps that ended count what they took; the running one counts its time so far but never
 * past 95% of what it usually takes (so the bar does not reach the end before the step does); the waiting ones
 * count what they usually take. Pure.
 */
export function progressOf(
  steps: readonly JobStep[],
  planned: readonly string[],
  expected: ReadonlyMap<string, number>,
  now: Date,
  state: "running" | "done" | "failed",
): Progress {
  const at = (iso: string) => Date.parse(iso);
  // The planned steps not yet started, in order: each planned key is used up by the first step that has it.
  const left = [...planned];
  for (const s of steps) {
    const i = left.indexOf(s.step);
    if (i !== -1) left.splice(i, 1);
  }
  const shown: Progress["steps"] = [
    ...steps.map((s, i) => {
      const running = state === "running" && i === steps.length - 1 && !s.endedAt;
      const end = s.endedAt ? at(s.endedAt) : now.getTime();
      return {
        step: s.step,
        label: s.label,
        state: running ? ("running" as const) : ("done" as const),
        ms: Math.max(0, end - at(s.startedAt)),
        expectedMs: expected.get(s.step),
      };
    }),
    ...(state === "running" ? left : []).map((step) => ({ step, label: STEP_LABELS[step] ?? step, state: "waiting" as const, expectedMs: expected.get(step) })),
  ];
  if (state !== "running") return { steps: shown, fraction: 1, leftMs: 0, slow: false };
  const unknown = shown.some((s) => s.state !== "done" && s.expectedMs === undefined);
  const current = shown.find((s) => s.state === "running");
  const slow = Boolean(current && current.expectedMs !== undefined && (current.ms ?? 0) > current.expectedMs);
  if (unknown) return { steps: shown, fraction: null, leftMs: null, slow };
  let done = 0;
  let total = 0;
  let leftMs = 0;
  for (const s of shown) {
    if (s.state === "done") {
      done += s.ms ?? 0;
      total += s.ms ?? 0;
    } else if (s.state === "running") {
      const usual = s.expectedMs!;
      const counted = Math.min(s.ms ?? 0, usual * 0.95);
      done += counted;
      total += usual;
      leftMs += Math.max(usual - (s.ms ?? 0), 0);
    } else {
      total += s.expectedMs!;
      leftMs += s.expectedMs!;
    }
  }
  return { steps: shown, fraction: total > 0 ? Math.min(0.99, done / total) : null, leftMs, slow };
}

/** The recent step times of one kind of job, newest first, for estimates(). */
export async function loadStepHistory(db: Db, kind: string): Promise<{ repo: string; step: string; ms: number }[]> {
  const found = await db.query("SELECT repo, step, ms FROM step_times WHERE kind = $1 ORDER BY id DESC LIMIT 500", [kind]);
  return found.rows.map((r: { repo: string; step: string; ms: number }) => ({ repo: r.repo, step: r.step, ms: Number(r.ms) }));
}

/** Stores how long each finished step of a successful job took, so later jobs can be estimated. */
export async function recordStepTimes(db: Db, kind: string, project: string, steps: readonly JobStep[]): Promise<void> {
  for (const s of steps) {
    if (!s.endedAt) continue;
    const ms = Date.parse(s.endedAt) - Date.parse(s.startedAt);
    if (!Number.isFinite(ms) || ms < 0) continue;
    await db.query(
      "INSERT INTO step_times (kind, repo, repo_id, step, ms) VALUES ($1, $2, (SELECT id FROM repos WHERE name = $2), $3, $4)",
      [kind, project, s.step, ms],
    );
  }
}
