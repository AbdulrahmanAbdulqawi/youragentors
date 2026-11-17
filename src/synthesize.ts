// The synthesizer: merges the three reviewers' findings into one review.
//
// It is plain code, not a model call. Its whole job is bookkeeping (group,
// rank, filter, lay out), and bookkeeping done by code cannot invent a
// finding, lose one, or be talked into anything by text in the change. It is
// also free, so the reviewers get the whole review budget. Pure: no I/O.

import type { Finding, ReviewerKind, ReviewerResult, Severity } from "./reviewer.ts";

const SEVERITY_ORDER: Severity[] = ["blocker", "should-fix", "nit"];
const rank = (severity: Severity): number => SEVERITY_ORDER.indexOf(severity);

/** One reviewer's view of an issue, kept when several reviewers raise the same line. */
export interface Note {
  reviewer: ReviewerKind;
  severity: Severity;
  title: string;
  explanation: string;
  suggestion: string;
  confidence: number;
}

/** One issue in the review: everything the reviewers said about one line. */
export interface Issue {
  file: string;
  line: number;
  /** The highest severity any reviewer gave it. */
  severity: Severity;
  /** The highest confidence any reviewer gave it. */
  confidence: number;
  /** The title from the note that set the severity. */
  title: string;
  /** Who raised it, in reviewer order. */
  reviewers: ReviewerKind[];
  /** One note per reviewer, most severe first. */
  notes: Note[];
}

export interface LeftOut {
  reason: "low confidence" | "duplicate";
  finding: Finding;
}

export interface Synthesis {
  issues: Issue[];
  counts: Record<Severity, number>;
  /** Findings that passed the reviewers' checks but are not in the review. */
  leftOut: LeftOut[];
  /** The threshold that was applied. */
  minConfidence: number;
}

const better = (a: Finding | Note, b: Finding | Note): number =>
  rank(a.severity) - rank(b.severity) || b.confidence - a.confidence;

/**
 * Merges findings into issues.
 *
 * - A finding below `minConfidence` is left out.
 * - Findings on the same file and line are one issue. When one reviewer says
 *   the same line twice, its stronger note is kept and the other is a
 *   duplicate. When different reviewers raise the same line, the issue takes
 *   the highest severity and keeps each reviewer's note: a bug and a missing
 *   test on one line are both worth reading, and are fixed together.
 * - Issues are ordered by severity, then confidence, then position.
 */
export function synthesize(findings: Finding[], minConfidence: number): Synthesis {
  const leftOut: LeftOut[] = [];
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.confidence < minConfidence) {
      leftOut.push({ reason: "low confidence", finding });
      continue;
    }
    const key = `${finding.file}\0${finding.line}`;
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }

  const issues: Issue[] = [];
  for (const group of groups.values()) {
    const byReviewer = new Map<ReviewerKind, Finding>();
    for (const finding of [...group].sort(better)) {
      if (byReviewer.has(finding.reviewer)) leftOut.push({ reason: "duplicate", finding });
      else byReviewer.set(finding.reviewer, finding);
    }
    const notes: Note[] = [...byReviewer.values()].sort(better).map((f) => ({
      reviewer: f.reviewer,
      severity: f.severity,
      title: f.title,
      explanation: f.explanation,
      suggestion: f.suggestion,
      confidence: f.confidence,
    }));
    const lead = notes[0]!;
    issues.push({
      file: group[0]!.file,
      line: group[0]!.line,
      severity: lead.severity,
      confidence: Math.max(...notes.map((n) => n.confidence)),
      title: lead.title,
      reviewers: notes.map((n) => n.reviewer),
      notes,
    });
  }
  issues.sort(
    (a, b) =>
      rank(a.severity) - rank(b.severity) ||
      b.confidence - a.confidence ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  const counts: Record<Severity, number> = { blocker: 0, "should-fix": 0, nit: 0 };
  for (const issue of issues) counts[issue.severity]++;
  return { issues, counts, leftOut, minConfidence };
}

export interface ReviewMeta {
  base: string;
  head: string;
  baseCommit: string;
  headCommit: string;
  files: number;
  added: number;
  deleted: number;
  skipped: { path: string; reason: string }[];
  reviewers: Pick<ReviewerResult, "reviewer" | "ok" | "error" | "dropped">[];
  model: string;
}

const HEADINGS: Record<Severity, string> = {
  blocker: "Blockers",
  "should-fix": "Should fix",
  nit: "Nits",
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Text from a model, made safe to sit inside a Markdown paragraph. */
const prose = (text: string): string => text.trim().replace(/\r\n/g, "\n");

/** The review as Markdown, for a person to read and, if they choose, post. */
export function renderReview(synthesis: Synthesis, meta: ReviewMeta): string {
  const { issues, counts, leftOut } = synthesis;
  const failed = meta.reviewers.filter((r) => !r.ok);
  const dropped = meta.reviewers.reduce((n, r) => n + r.dropped.length, 0);
  const out: string[] = [`# Review: \`${meta.head}\` into \`${meta.base}\``, ""];

  // The verdict first, in one line, and plainly when there is nothing.
  if (issues.length === 0) {
    out.push(
      failed.length === 0
        ? "**Nothing worth raising.** The reviewers found no problems in this change."
        : "**No findings, but the review is incomplete** (see below).",
    );
  } else {
    const parts = SEVERITY_ORDER.filter((s) => counts[s] > 0).map((s) =>
      s === "blocker" ? plural(counts[s], "blocker") : s === "nit" ? plural(counts[s], "nit") : `${counts[s]} to fix`,
    );
    out.push(`**${parts.join(", ")}.**`);
  }
  for (const reviewer of failed) {
    out.push(
      "",
      `> **The ${reviewer.reviewer} reviewer did not finish, so this review does not cover ${reviewer.reviewer}.** ${prose(reviewer.error ?? "")}`,
    );
  }
  out.push(
    "",
    `Reviewed ${plural(meta.files, "file")} (+${meta.added} -${meta.deleted}), ` +
      `\`${meta.baseCommit.slice(0, 7)}\`..\`${meta.headCommit.slice(0, 7)}\`, for correctness, security and tests.`,
  );

  let number = 0;
  for (const severity of SEVERITY_ORDER) {
    const group = issues.filter((issue) => issue.severity === severity);
    if (group.length === 0) continue;
    out.push("", `## ${HEADINGS[severity]}`);
    for (const issue of group) {
      number++;
      out.push(
        "",
        `### ${number}. ${prose(issue.title)}`,
        "",
        `\`${issue.file}:${issue.line}\` · ${issue.reviewers.join(", ")} · confidence ${issue.confidence.toFixed(2)}`,
      );
      for (const note of issue.notes) {
        out.push("");
        // With several reviewers on one line, say who says what.
        if (issue.notes.length > 1) {
          const own = note.title !== issue.title ? ` ${prose(note.title)}.` : "";
          out.push(`**${note.reviewer}** (${note.severity}):${own} ${prose(note.explanation)}`);
        } else {
          out.push(prose(note.explanation));
        }
        if (note.suggestion) out.push("", `Suggested fix: ${prose(note.suggestion)}`);
      }
    }
  }

  // What is not in the review, so nothing is silently missing.
  const notes: string[] = [];
  // Low-confidence findings are listed by title, one line each, because a real
  // bug can score as low as a false alarm: reading a title costs nothing.
  // Duplicates are not listed; the stronger note on the same line is in the review.
  const low = leftOut
    .filter((l) => l.reason === "low confidence")
    .map((l) => l.finding)
    .sort((a, b) => better(a, b) || a.file.localeCompare(b.file) || a.line - b.line);
  if (low.length > 0) {
    const oneLine = (text: string) => prose(text).replace(/\s*\n\s*/g, " ");
    notes.push(
      [
        `${plural(low.length, "finding")} below confidence ${synthesis.minConfidence.toFixed(2)} left out, because the reviewer was not sure:`,
        "",
        ...low.map(
          (f) => `- \`${f.file}:${f.line}\` · ${f.reviewer} · ${f.severity} · confidence ${f.confidence.toFixed(2)}: ${oneLine(f.title)}`,
        ),
      ].join("\n"),
    );
  }
  if (dropped > 0) {
    notes.push(`${plural(dropped, "finding")} dropped for not pointing at a line of the change.`);
  }
  if (meta.skipped.length > 0) {
    notes.push(
      `Not reviewed: ${meta.skipped.map((s) => `\`${s.path}\` (${s.reason})`).join(", ")}.`,
    );
  }
  out.push("", "---", "");
  for (const note of notes) out.push(note, "");
  out.push(
    `Written by DevCrew's reviewers (${meta.model}) from the diff. It is a suggestion: nobody has checked it, and it can be wrong.`,
  );
  return `${out.join("\n")}\n`;
}
