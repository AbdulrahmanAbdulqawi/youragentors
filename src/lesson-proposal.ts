// A finished lesson on the learner's own project, as a proposal on the Implement page (asked for by Abdulrahman,
// 2026-11-28). The lesson's approve still only marks it done; sending it is a second press of its own. This makes the
// files of a proposal folder, which saveProposal (src/proposals.ts) writes under DevCrew's own proposals/. From there
// nothing goes further unless a person opens a draft pull request with open-pr and types yes (CLAUDE.md's one write).
//
// Pure: it reads the lesson record only.

import { LessonError } from "./lesson.ts";
import type { LessonRecord } from "./lesson-run.ts";
import { allowsFile } from "./spec.ts";

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Why a file outside the plan is there, for a lesson that did not keep the implementer's own reason. */
const NO_REASON = "The plan did not name this file. The lesson did not keep the implementer's reason: read its change before you accept it.";

/** The files of the proposal a finished lesson on a project becomes. Refuses anything else, in plain words. */
export function lessonProposalFiles(record: LessonRecord): Record<string, string> {
  const { lesson, project, change } = record;
  if (!project) throw new LessonError("Only a lesson on your own project can go to the Implement page: the practice restaurant is a copy made for the lesson.");
  if (lesson.state !== "done") throw new LessonError("Only a finished lesson goes to the Implement page: approve the change first.");
  if (!change || !project.spec) throw new LessonError("This lesson has no change to send.");
  if (record.sentAs) throw new LessonError(`This lesson is already a proposal on the Implement page: ${record.sentAs}.`);
  const { source, spec } = project;
  // The base is the lesson's branch: a pull request goes into a branch, and the commit says where the change starts.
  const where = { repoRoot: source.root, base: source.branch, baseCommit: source.baseCommit };
  const fromLesson = { id: lesson.id, learner: lesson.learner, approvedAt: lesson.approvedAt };

  // A lesson that kept its run's proposal (since 2026-11-28): that proposal, as the Implement page would have saved it.
  if (change.proposal) {
    const result = JSON.parse(change.proposal["result.json"] ?? "{}") as Record<string, unknown>;
    return { ...change.proposal, "result.json": json({ ...result, ...where, fromLesson }) };
  }

  // A lesson from before: a proposal made from what the lesson kept, saying so.
  const files = Object.keys(change.files);
  const outside = files.filter((file) => !allowsFile(spec.files, file)).map((file) => ({ file, why: NO_REASON }));
  const created = [...change.patch.matchAll(/^diff --git a\/.+ b\/(.+)\nnew file mode /gm)].map((m) => m[1]!);
  const points = lesson.run?.points ?? [];
  const count = (severity: string) => points.filter((p) => p.severity === severity).length;
  const verdict = lesson.steps.map((s) => /^The project's tests: (.+)\.$/.exec(s.text)?.[1]).filter(Boolean).at(-1);
  const took = lesson.approvedAt ? Date.parse(lesson.approvedAt) - Date.parse(lesson.startedAt) : undefined;
  const result = {
    status: "ready",
    headline:
      "Ready: made and approved in a lesson; the lesson kept the review's points, not the whole review." +
      (outside.length === 0 ? "" : ` ${outside.length === 1 ? "1 file is" : `${outside.length} files are`} outside the spec and need${outside.length === 1 ? "s" : ""} your OK before a pull request.`),
    reasons: [],
    goal: spec.goal,
    ...where,
    edits: { files, created, refused: [], outside },
    // A run is ready only when every code check of its spec passed (src/implement.ts), and a lesson is done only after
    // a ready run: so each check passed, though the lesson did not keep where each matched.
    contract: { passed: true, checks: spec.checks.map((c) => ({ ...c, passed: true })) },
    review: {
      counts: { blocker: count("blocker"), "should-fix": count("should-fix"), nit: count("nit") },
      issues: points.map((p) => ({ severity: p.severity, file: p.file, line: p.line, title: p.title, notes: [{ explanation: "The lesson kept this point's title, not the reviewer's reasons." }] })),
    },
    ...(verdict
      ? { tests: { verdict, ok: verdict === "passed", summary: "From the lesson's steps: the project's own tests ran on the change. The lesson did not keep the run's details." } }
      : {}),
    costUsd: record.spentUsd,
    // The whole lesson's time, from its start to the approval: the lesson did not keep its run's own.
    ...(took !== undefined && took >= 0 ? { durationMs: took } : {}),
    fromLesson: { ...fromLesson, keptOnly: true },
  };
  const handoff = [
    "# Handoff from the implementer",
    "",
    "The lesson did not keep the implementer's own note: it was finished before lessons kept their whole proposal. What it changed is in the patch.",
    ...(outside.length === 0
      ? []
      : ["", "## Files outside the spec", "", "The spec did not name these. A person must accept them before this change becomes a pull request.", "", ...outside.map((o) => `- \`${o.file}\`: ${o.why}`)]),
  ];
  const review = [
    `# Review: the points the lesson kept`,
    "",
    points.length === 0 ? "The reviewers raised no points." : "The lesson kept the review's points, not the whole review.",
    ...(points.length === 0 ? [] : ["", ...points.map((p) => `- **${p.severity}** \`${p.file}:${p.line}\`: ${p.title}`)]),
  ];
  return {
    "spec.json": json(spec),
    "handoff.md": `${handoff.join("\n")}\n`,
    "result.json": json(result),
    "change.patch": change.patch,
    "review.md": `${review.join("\n")}\n`,
  };
}
