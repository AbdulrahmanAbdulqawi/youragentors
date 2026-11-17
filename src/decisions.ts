// What your decisions on review findings say about the reviewers: per reviewer
// and per confidence band, how often a finding was fixed, had its fix copied,
// was called not a problem, or was put off. It is the data the confidence
// threshold and the reviewers' instructions should later be tuned on.
// Pure, apart from loadDecisions. No model call.

import type { Db } from "./db.ts";
import { type Finding, REVIEWER_KINDS, type ReviewerKind } from "./reviewer.ts";

/** What a person can decide about a finding. DevCrew acts on none of them. */
export const CHOICES = ["copied", "fixed", "not_a_problem", "later"] as const;
export type Choice = (typeof CHOICES)[number];

/** Below this many verdicts the numbers say more about chance than about the reviewers. */
export const ENOUGH_VERDICTS = 20;

/** Confidence bands, highest first, matching the reviewers' own scale (0.9 traced, 0.6 probable, under 0.5 a hunch). */
export const BANDS = [
  { label: "0.90 and above", min: 0.9 },
  { label: "0.70 to 0.89", min: 0.7 },
  { label: "0.50 to 0.69", min: 0.5 },
  { label: "below 0.50", min: 0 },
] as const;

/** One line of one review that the person decided on, with what the reviewers said about it. */
export interface DecidedLine {
  runId: number;
  file: string;
  line: number;
  choice: Choice;
  /** Every finding the reviewers made on this line, the low-confidence ones included. */
  findings: Finding[];
}

export type Tally = Record<Choice, number>;

export interface DecisionReport {
  /** Decided lines, and the reviews they are in. */
  lines: number;
  reviews: number;
  /** Lines with a verdict: fixed, copied or not a problem ("later" is not one). */
  verdicts: number;
  enough: boolean;
  byReviewer: Record<ReviewerKind, Tally>;
  /** In the order of BANDS. */
  byBand: Tally[];
  /** Decided lines with no finding stored for them; counted nowhere else. */
  unmatched: number;
}

const emptyTally = (): Tally => ({ copied: 0, fixed: 0, not_a_problem: 0, later: 0 });

export function decisionReport(lines: DecidedLine[]): DecisionReport {
  const byReviewer = Object.fromEntries(REVIEWER_KINDS.map((kind) => [kind, emptyTally()])) as Record<ReviewerKind, Tally>;
  const byBand = BANDS.map(emptyTally);
  let unmatched = 0;

  for (const decided of lines) {
    // A reviewer that said the same line twice counts once, with its surer finding.
    const strongest = new Map<ReviewerKind, Finding>();
    for (const finding of decided.findings) {
      const kept = strongest.get(finding.reviewer);
      if (!kept || finding.confidence > kept.confidence) strongest.set(finding.reviewer, finding);
    }
    if (strongest.size === 0) unmatched++;
    // A line raised by several reviewers counts once for each of them.
    for (const finding of strongest.values()) {
      byReviewer[finding.reviewer][decided.choice]++;
      byBand[BANDS.findIndex((band) => finding.confidence >= band.min)]![decided.choice]++;
    }
  }

  const verdicts = lines.filter((l) => l.choice !== "later").length;
  return {
    lines: lines.length,
    reviews: new Set(lines.map((l) => l.runId)).size,
    verdicts,
    enough: verdicts >= ENOUGH_VERDICTS,
    byReviewer,
    byBand,
    unmatched,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Useful" is fixed or copied, out of the findings with a verdict. */
function useful(t: Tally): string {
  const judged = t.fixed + t.copied + t.not_a_problem;
  return judged === 0 ? "-" : `${t.fixed + t.copied} of ${judged}`;
}

function table(heading: string, rows: [string, Tally][]): string[] {
  const head = ["fixed", "copied", "not a problem", "later", "useful"];
  const width = Math.max(heading.length, ...rows.map(([label]) => label.length + 2));
  const out = [`${heading.padEnd(width)}  ${head.map((h) => h.padStart(Math.max(h.length, 6))).join("  ")}`];
  for (const [label, t] of rows) {
    const cells = [t.fixed, t.copied, t.not_a_problem, t.later].map(String).concat(useful(t));
    out.push(`${`  ${label}`.padEnd(width)}  ${cells.map((c, i) => c.padStart(Math.max(head[i]!.length, 6))).join("  ")}`);
  }
  return out;
}

/** The report as plain text, for the terminal. */
export function renderDecisionReport(r: DecisionReport): string {
  if (r.lines === 0) {
    return "No decisions yet. Decide on findings on the screen (node src/cli.ts serve), then run this again.\n";
  }
  const later = r.lines - r.verdicts;
  const out = [
    `Your decisions on review findings: ${plural(r.lines, "line")} in ${plural(r.reviews, "review")}. ` +
      `${r.verdicts} with a verdict (fixed, copied or not a problem)${later > 0 ? `, ${later} for later` : ""}.`,
    "",
  ];
  if (!r.enough) {
    out.push(
      `Too few to act on: about ${ENOUGH_VERDICTS} verdicts are needed before these numbers say anything about the reviewers. Keep deciding on the screen.`,
      "",
    );
  }
  out.push(...table("By reviewer", REVIEWER_KINDS.map((kind) => [kind, r.byReviewer[kind]])), "");
  out.push(...table("By confidence", BANDS.map((band, i) => [band.label, r.byBand[i]!])), "");
  out.push('"Useful" is fixed or copied, out of the findings with a verdict. A line raised by several reviewers counts once for each of them.');
  if (r.unmatched > 0) {
    out.push(`${plural(r.unmatched, "decided line")} had no finding stored with it and ${r.unmatched === 1 ? "is" : "are"} not counted.`);
  }
  return `${out.join("\n")}\n`;
}

/** A stored review's reviewers, as the `runs` row holds them. */
interface StoredReviewers {
  reviewers?: Array<{ reviewer: ReviewerKind; findings?: Finding[] }>;
}

/** Every decision, with the findings its review stored for that line. */
export async function loadDecisions(db: Db): Promise<DecidedLine[]> {
  const result = await db.query(
    `SELECT d.run_id, d.file, d.line, d.choice, r.detail
       FROM review_decisions d JOIN runs r ON r.id = d.run_id
      WHERE r.kind = 'review'
      ORDER BY d.decided_at`,
  );
  return result.rows.map((row: { run_id: string; file: string; line: number; choice: string; detail: StoredReviewers }) => {
    if (!CHOICES.includes(row.choice as Choice)) {
      throw new Error(`review_decisions has an unknown choice "${row.choice}" (run ${row.run_id}, ${row.file}:${row.line})`);
    }
    const findings = (row.detail.reviewers ?? []).flatMap((r) =>
      (r.findings ?? []).filter((f) => f.file === row.file && f.line === row.line).map((f) => ({ ...f, reviewer: r.reviewer })),
    );
    return { runId: Number(row.run_id), file: row.file, line: row.line, choice: row.choice as Choice, findings };
  });
}
