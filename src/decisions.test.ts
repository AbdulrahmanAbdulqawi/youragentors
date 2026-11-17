import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "./db.ts";
import { type DecidedLine, decisionReport, ENOUGH_VERDICTS, loadDecisions, renderDecisionReport } from "./decisions.ts";
import type { Finding } from "./reviewer.ts";

const finding = (over: Partial<Finding> = {}): Finding => ({
  reviewer: "correctness",
  file: "src/cart.js",
  line: 5,
  severity: "blocker",
  title: "Off-by-one in the loop",
  explanation: "The loop reads one item past the end.",
  suggestion: "Use < instead of <=.",
  confidence: 0.95,
  ...over,
});

const decided = (choice: DecidedLine["choice"], findings: Finding[], runId = 1, line = 5): DecidedLine => ({
  runId,
  file: "src/cart.js",
  line,
  choice,
  findings,
});

test("decisions are counted per reviewer and per confidence band", () => {
  const report = decisionReport([
    decided("fixed", [finding({ confidence: 0.95 })]),
    decided("not_a_problem", [finding({ confidence: 0.55 })], 1, 6),
    // Two reviewers on one line: it counts once for each of them, in each one's band.
    decided("copied", [finding({ reviewer: "security", confidence: 0.75 }), finding({ reviewer: "tests", confidence: 0.4 })], 2, 7),
    // One reviewer saying a line twice counts once, with its surer finding.
    decided("later", [finding({ reviewer: "tests", confidence: 0.3 }), finding({ reviewer: "tests", confidence: 0.6 })], 3, 8),
  ]);
  assert.equal(report.lines, 4);
  assert.equal(report.reviews, 3);
  assert.equal(report.verdicts, 3, '"later" is not a verdict');
  assert.equal(report.enough, false);
  assert.deepEqual(report.byReviewer.correctness, { copied: 0, fixed: 1, not_a_problem: 1, later: 0 });
  assert.deepEqual(report.byReviewer.security, { copied: 1, fixed: 0, not_a_problem: 0, later: 0 });
  assert.deepEqual(report.byReviewer.tests, { copied: 1, fixed: 0, not_a_problem: 0, later: 1 });
  assert.deepEqual(report.byBand, [
    { copied: 0, fixed: 1, not_a_problem: 0, later: 0 }, // 0.90 and above
    { copied: 1, fixed: 0, not_a_problem: 0, later: 0 }, // 0.70 to 0.89
    { copied: 0, fixed: 0, not_a_problem: 1, later: 1 }, // 0.50 to 0.69
    { copied: 1, fixed: 0, not_a_problem: 0, later: 0 }, // below 0.50
  ]);
  assert.equal(report.unmatched, 0);
});

test("a decided line with no stored finding is counted as unmatched, not guessed", () => {
  const report = decisionReport([decided("fixed", [])]);
  assert.equal(report.unmatched, 1);
  assert.equal(report.byReviewer.correctness.fixed, 0);
  assert.match(renderDecisionReport(report), /1 decided line had no finding stored with it and is not counted\./);
});

test("the report says plainly when there is too little to act on, and stops saying it at enough verdicts", () => {
  const few = renderDecisionReport(decisionReport([decided("fixed", [finding()]), decided("not_a_problem", [finding()], 1, 6)]));
  assert.match(few, /^Your decisions on review findings: 2 lines in 1 review\. 2 with a verdict/);
  assert.match(few, /Too few to act on: about 20 verdicts are needed/);
  assert.match(few, /^  correctness +1 +0 +1 +0 +1 of 2$/m, "fixed, copied, not a problem, later, useful");
  assert.match(few, /^  security +0 +0 +0 +0 +-$/m, "no verdict, no ratio");

  const many = decisionReport(Array.from({ length: ENOUGH_VERDICTS }, (_, i) => decided("fixed", [finding()], 1, i + 1)));
  assert.equal(many.enough, true);
  assert.ok(!renderDecisionReport(many).includes("Too few"));

  assert.match(renderDecisionReport(decisionReport([])), /^No decisions yet\./);
});

test("decisions are loaded with the findings their review stored for that line", async () => {
  const detail = {
    reviewers: [
      { reviewer: "correctness", findings: [finding({ line: 5 }), finding({ line: 9, title: "elsewhere" })] },
      { reviewer: "tests", findings: [finding({ reviewer: "tests", line: 5, confidence: 0.4 })] },
      { reviewer: "security", findings: [] },
    ],
  };
  let sql = "";
  const db = {
    query: async (text: string) => {
      sql = text;
      return { rows: [{ run_id: "212", file: "src/cart.js", line: 5, choice: "fixed", detail }] };
    },
  } as unknown as Db;
  const [line] = await loadDecisions(db);
  assert.match(sql, /JOIN runs r ON r\.id = d\.run_id\s+WHERE r\.kind = 'review'/);
  assert.equal(line!.runId, 212);
  assert.equal(line!.choice, "fixed");
  assert.deepEqual(line!.findings.map((f) => [f.reviewer, f.line]), [["correctness", 5], ["tests", 5]]);

  const bad = { query: async () => ({ rows: [{ run_id: "1", file: "a", line: 1, choice: "approve", detail: {} }] }) } as unknown as Db;
  await assert.rejects(loadDecisions(bad), /unknown choice "approve"/);
});
