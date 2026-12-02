// The review command: read a change, plan its budget, run the three
// reviewers in parallel, and merge what they found into one review.

import { randomBytes } from "node:crypto";
import { type CallModel, MAX_OUTPUT_TOKENS, type ModelTool } from "./agent.ts";
import { searchTool } from "./ask.ts";
import { allowanceForReview, planReview, REVIEW_SPLIT, type ReviewPlan, spentThisMonth } from "./budget.ts";
import { type Config, requireCredentials } from "./config.ts";
import { type Db, logRun } from "./db.ts";
import { type Change, type DiffFile, renderChange, renderSkipped } from "./diff.ts";
import type { Embedder } from "./embed.ts";
import { maxTokens, priceFor, utf8Bytes } from "./pricing.ts";
import { formatChunks } from "./prompt.ts";
import { IDENTIFIER_KEYWORD_WEIGHT, retrieve } from "./retrieve.ts";
import { readFileAtCommit, readFileTool } from "./review-tools.ts";
import { REVIEWER_KINDS, type ReviewerKind, reviewerPrompt, type ReviewerResult, runReviewer } from "./reviewer.ts";
import { renderReview, type Synthesis, synthesize } from "./synthesize.ts";
import type { ReviewTracer } from "./trace.ts";
import { fileIndentation, languageOf, lineStyle, nameCaseOf } from "./conventions.ts";
import { approvedRules, type WayRule } from "./project-way.ts";

/** Tool calls a reviewer may make when the budget allows all of them. */
export const REVIEW_TOOL_CALLS = 4;
/** The most bytes one tool result may hold; the budget plan relies on it. */
export const REVIEW_TOOL_BYTES = 9000;
/**
 * The reviewers of a change. budget.ts gives each of them the same share of
 * the review's allowance (REVIEW_SPLIT), so the two must agree on the count.
 */
const REVIEWERS: readonly ReviewerKind[] = REVIEWER_KINDS;
if (REVIEWERS.length !== REVIEW_SPLIT.reviewers) {
  throw new Error("REVIEW_SPLIT.reviewers does not match the number of reviewers");
}

/** One reviewer's share of a review, priced with that reviewer's own model. */
export interface ReviewerPlan extends ReviewPlan {
  model: string;
  /** False when the model has no list price here and the dearest was assumed. */
  priceKnown: boolean;
}

export interface PreparedReview {
  /** The diff as the reviewers will read it. */
  rendered: string;
  /** Bytes of the largest reviewer prompt: instructions plus the rendered diff. */
  promptBytes: number;
  /** An upper bound on the tokens of that prompt. */
  promptTokens: number;
  /** What this review may spend in total, after the monthly cap. */
  allowanceUsd: number;
  /** Each reviewer's own plan: the same share of the allowance, its own model and price. */
  plans: Record<ReviewerKind, ReviewerPlan>;
  /** The most the whole review can cost: every reviewer's worst case added up. */
  worstCaseUsd: number;
  /** The fewest tool calls any reviewer gets. */
  toolCalls: number;
  /** False when any reviewer's model has no list price here and the dearest was assumed. */
  priceKnown: boolean;
}

/** The reviewers' models in one line: a single name when they all use the same one. */
export function describeModels(models: Config["review"]["models"]): string {
  const names = REVIEWERS.map((kind) => models[kind]);
  return names.every((name) => name === names[0]) ? names[0]! : REVIEWERS.map((kind) => `${kind} ${models[kind]}`).join(", ");
}

/**
 * Sizes a review before any model call. Throws BudgetError when the month is
 * used up or the change is too large for any one reviewer's share.
 */
export function prepareReview(config: Config, change: Change, spent: number): PreparedReview {
  const rendered = renderChange(change.files) + renderSkipped(change.skipped);
  // The real prompts, with the longest boundary and tool list they can have.
  const promptBytesOf = (kind: ReviewerKind) => {
    const prompt = reviewerPrompt(kind, rendered, "0".repeat(12), {
      names: ["read_file", "search"],
      maxCalls: REVIEW_TOOL_CALLS,
    });
    return utf8Bytes(prompt.system) + utf8Bytes(prompt.user);
  };
  const allowanceUsd = allowanceForReview(config.budget, spent);
  // Every reviewer gets the same share; what that share buys depends on its model.
  const plans = Object.fromEntries(
    REVIEWERS.map((kind) => {
      const model = config.review.models[kind];
      const { price, known } = priceFor(model);
      const plan = planReview({
        allowanceUsd,
        price,
        promptBytes: promptBytesOf(kind),
        toolBytes: REVIEW_TOOL_BYTES,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        maxToolCalls: REVIEW_TOOL_CALLS,
      });
      return [kind, { ...plan, model, priceKnown: known }];
    }),
  ) as Record<ReviewerKind, ReviewerPlan>;
  const all = REVIEWERS.map((kind) => plans[kind]);
  const promptBytes = Math.max(...REVIEWERS.map(promptBytesOf));
  return {
    rendered,
    promptBytes,
    promptTokens: maxTokens(promptBytes),
    allowanceUsd,
    plans,
    worstCaseUsd: all.reduce((sum, p) => sum + p.reviewerWorstCaseUsd, 0),
    toolCalls: Math.min(...all.map((p) => p.toolCalls)),
    priceKnown: all.every((p) => p.priceKnown),
  };
}

/** A plain-text summary of the change and the plan, for the terminal. */
export function describeReview(config: Config, change: Change, prepared: PreparedReview | undefined): string {
  const short = (sha: string) => sha.slice(0, 7);
  const out: string[] = [
    `Change: ${change.repoRoot}`,
    `  ${change.base} (${short(change.baseCommit)}) -> ${change.head} (${short(change.headCommit)}), ` +
      `from their merge base ${short(change.mergeBase)}`,
    `Files to review: ${change.files.length} (+${change.added} -${change.deleted} lines)`,
  ];
  for (const file of change.files) {
    let plus = 0;
    let minus = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") plus++;
        else if (line.kind === "del") minus++;
      }
    }
    out.push(`  ${file.path} (${file.status}${file.oldPath ? `, was ${file.oldPath}` : ""}) +${plus} -${minus}`);
  }
  if (change.skipped.length > 0) {
    out.push(`Skipped: ${change.skipped.length}`);
    for (const skip of change.skipped) out.push(`  ${skip.path} (${skip.reason})`);
  }
  if (!prepared) {
    out.push("Nothing to review: the change has no reviewable lines.");
    return out.join("\n");
  }
  out.push(
    `Size: ${prepared.promptBytes.toLocaleString("en-US")} bytes per reviewer prompt, ` +
      `at most ${prepared.promptTokens.toLocaleString("en-US")} tokens`,
    `Budget: review allowance $${prepared.allowanceUsd.toFixed(2)} (cap $${config.budget.maxUsdPerReview.toFixed(2)})`,
  );
  for (const kind of REVIEWERS) {
    const plan = prepared.plans[kind];
    out.push(
      `  ${kind}: ${plan.model}` +
        (plan.priceKnown ? "" : " (no list price known; the dearest model was assumed)") +
        `, $${plan.reviewerUsd.toFixed(2)}, worst case $${plan.reviewerWorstCaseUsd.toFixed(4)}, ` +
        `tool calls allowed ${plan.toolCalls}/${REVIEW_TOOL_CALLS}`,
    );
  }
  out.push("  synthesizer: plain code, no model call", `  whole review, worst case: $${prepared.worstCaseUsd.toFixed(4)}`);
  return out.join("\n");
}

export interface ReviewDeps {
  db: Db;
  config: Config;
  callModel: CallModel;
  /**
   * Gives the reviewers a `search` tool over the repository's index. Absent
   * when the repository is not indexed; they then have `read_file` only.
   */
  index?: { repo: string; embed: Embedder };
  /** Sends each review to Langfuse; absent when tracing is not configured. */
  tracer?: ReviewTracer;
  /**
   * True when the caller logs this review in its own run, so it is not
   * logged twice: `implement` logs its implementer and its review as one run.
   */
  skipLog?: boolean;
  /** The project whose approved habits the style check compares the change with (W8); else the index's. */
  project?: string;
}

/**
 * The `search` tool over a repository's index, for a reviewer or the
 * implementer. Each result holds whole chunks up to `maxBytes`, the size
 * their budget plans count on.
 */
export function indexSearchTool(db: Db, index: { repo: string; embed: Embedder }, boundary: string, maxBytes: number): ModelTool {
  return searchTool(async (query) => {
    const hits = await retrieve(db, index.embed, index.repo, query, 6, IDENTIFIER_KEYWORD_WEIGHT);
    // Take chunks while they fit: the budget plan counted on this size.
    const kept = [];
    for (const hit of hits) {
      if (utf8Bytes(formatChunks([...kept, hit], boundary)) > maxBytes) break;
      kept.push(hit);
    }
    return kept.length > 0 ? formatChunks(kept, boundary) : "No chunks found for that query.";
  });
}

export interface ReviewResult {
  change: Change;
  prepared: PreparedReview;
  reviewers: ReviewerResult[];
  /** Whether the reviewers had the search tool. */
  searchAvailable: boolean;
  /** The reviewers' findings merged into one review. */
  synthesis: Synthesis;
  /** The review as Markdown. */
  markdown: string;
  /** The style check's notes (W8): plain code, kept apart from the reviewers' issues and their counts. */
  style: StyleNote[];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

/** Runs the reviewers on a change and logs the run. */
export async function runReview(deps: ReviewDeps, change: Change): Promise<ReviewResult> {
  const { db, config } = deps;
  const started = Date.now();
  // Fail before any work if the credentials are missing, the month is used
  // up, or the change is too large for the budget.
  const credentials = requireCredentials(config);
  const prepared = prepareReview(config, change, await spentThisMonth(db));
  const boundary = randomBytes(6).toString("hex");

  const tools = [
    readFileTool(async (path, startLine, endLine) => {
      const read = await readFileAtCommit(change.repoRoot, change.headCommit, path, {
        startLine,
        endLine,
        maxBytes: REVIEW_TOOL_BYTES,
        boundary,
      });
      return read.text;
    }),
  ];
  const { index } = deps;
  if (index) tools.push(indexSearchTool(db, index, boundary, REVIEW_TOOL_BYTES));

  // In parallel: the reviewers do not see each other's work.
  const reviewersStarted = Date.now();
  const reviewers = await Promise.all(
    REVIEWERS.map((kind) => {
      const plan = prepared.plans[kind];
      return runReviewer({ callModel: deps.callModel, credentials, model: plan.model, tools }, kind, change, prepared.rendered, {
        maxUsd: plan.reviewerUsd,
        maxToolCalls: plan.toolCalls,
        toolBytes: REVIEW_TOOL_BYTES,
        boundary,
      });
    }),
  );

  const synthesisStarted = Date.now();
  const synthesis = synthesize(
    reviewers.flatMap((r) => r.findings),
    config.review.minConfidence,
  );
  // The project's way (W8): the change's new lines against the habits a person approved; plain code, $0.
  const project = deps.project ?? index?.repo;
  const style = project ? styleNotes(change.files, await approvedRules(db, project)) : [];
  const markdown = renderReview(synthesis, {
    base: change.base,
    head: change.head,
    baseCommit: change.baseCommit,
    headCommit: change.headCommit,
    files: change.files.length,
    added: change.added,
    deleted: change.deleted,
    skipped: change.skipped,
    reviewers,
    model: describeModels(config.review.models),
  }) + styleMarkdown(style);
  const synthesisEnded = Date.now();

  const sum =(pick: (r: ReviewerResult) => number) => reviewers.reduce((total, r) => total + pick(r), 0);
  const result: ReviewResult = {
    change,
    prepared,
    reviewers,
    searchAvailable: index !== undefined,
    synthesis,
    markdown,
    style,
    inputTokens: sum((r) => r.inputTokens),
    outputTokens: sum((r) => r.outputTokens),
    costUsd: sum((r) => r.costUsd),
    durationMs: Date.now() - started,
  };
  if (!deps.skipLog) await logRun(db, {
    kind: "review",
    repo: index?.repo,
    durationMs: result.durationMs,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    costUsd: result.costUsd,
    ok: reviewers.every((r) => r.ok),
    detail: {
      model: describeModels(config.review.models),
      models: config.review.models,
      auth: config.auth.mode,
      repoRoot: change.repoRoot,
      base: change.base,
      head: change.head,
      baseCommit: change.baseCommit,
      headCommit: change.headCommit,
      files: change.files.length,
      added: change.added,
      deleted: change.deleted,
      searchAvailable: result.searchAvailable,
      plan: prepared.plans,
      review: { counts: synthesis.counts, issues: synthesis.issues, leftOut: synthesis.leftOut.length },
      style,
      reviewers: reviewers.map((r) => ({
        reviewer: r.reviewer,
        model: prepared.plans[r.reviewer].model,
        modelsUsed: r.modelsUsed,
        costByModel: r.costByModel,
        ok: r.ok,
        error: r.error,
        findings: r.findings,
        dropped: r.dropped,
        toolCalls: r.toolCalls,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        costUsd: r.costUsd,
        durationMs: r.durationMs,
      })),
    },
  });

  const summary =
    `${change.base} (${change.baseCommit.slice(0, 7)}) -> ${change.head} (${change.headCommit.slice(0, 7)}): ` +
    `${change.files.length} files, +${change.added} -${change.deleted}`;
  await deps.tracer?.({
    repo: index?.repo ?? change.repoRoot,
    model: describeModels(config.review.models),
    startedAt: started,
    endedAt: started + result.durationMs,
    input: summary,
    output: markdown,
    ok: reviewers.every((r) => r.ok),
    metadata: {
      auth: config.auth.mode,
      files: change.files.length,
      added: change.added,
      deleted: change.deleted,
      issues: synthesis.issues.length,
      left_out: synthesis.leftOut.length,
      tool_calls_allowed: prepared.toolCalls,
      search_available: result.searchAvailable,
    },
    // The reviewers start together; each ends after its own duration.
    reviewers: reviewers.map((r) => ({
      name: r.reviewer,
      model: prepared.plans[r.reviewer].model,
      startedAt: reviewersStarted,
      endedAt: reviewersStarted + r.durationMs,
      ok: r.ok,
      input: `${r.reviewer} review of ${summary}`,
      output: r.ok ? JSON.stringify(r.findings) : `FAILED: ${r.error}`,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
      metadata: { findings: r.findings.length, dropped: r.dropped.length, tool_calls: r.toolCalls.length },
    })),
    synthesizer: {
      name: "synthesizer",
      startedAt: synthesisStarted,
      endedAt: synthesisEnded,
      ok: true,
      input: `${reviewers.reduce((n, r) => n + r.findings.length, 0)} findings, minimum confidence ${synthesis.minConfidence}`,
      output: JSON.stringify({ counts: synthesis.counts, leftOut: synthesis.leftOut.length }),
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      metadata: { issues: synthesis.issues.length, left_out: synthesis.leftOut.length, model_call: false },
    },
  });
  return result;
}

/**
 * What each reviewer did, one block per reviewer: for the person running the
 * review, not part of the review itself.
 */
export function describeReviewers(result: ReviewResult): string {
  const out: string[] = [];
  for (const reviewer of result.reviewers) {
    out.push(
      `${reviewer.reviewer} reviewer: ` +
        (reviewer.ok
          ? `${reviewer.findings.length} finding${reviewer.findings.length === 1 ? "" : "s"}` +
            (reviewer.dropped.length > 0 ? `, ${reviewer.dropped.length} dropped` : "")
          : `FAILED: ${reviewer.error}`) +
        `, ${reviewer.inputTokens} in / ${reviewer.outputTokens} out tokens, $${reviewer.costUsd.toFixed(4)}, ` +
        `${(reviewer.durationMs / 1000).toFixed(1)}s`,
    );
    for (const finding of reviewer.findings) {
      out.push(
        `  [${finding.severity}] ${finding.file}:${finding.line}  ${finding.title}  (confidence ${finding.confidence.toFixed(2)})`,
      );
    }
    for (const dropped of reviewer.dropped) {
      out.push(`  dropped (${dropped.reason}): ${JSON.stringify(dropped.raw).slice(0, 200)}`);
    }
    if (reviewer.toolCalls.length > 0) out.push(`  tool calls: ${reviewer.toolCalls.join("; ").slice(0, 400)}`);
  }
  return out.join("\n");
}

/** The whole review as data: what was reviewed, the merged issues, and what was left out. */
export function reviewAsJson(config: Config, result: ReviewResult): unknown {
  const { change, synthesis } = result;
  return {
    change: {
      repoRoot: change.repoRoot,
      base: change.base,
      head: change.head,
      baseCommit: change.baseCommit,
      headCommit: change.headCommit,
      mergeBase: change.mergeBase,
      files: change.files.map((file) => ({ path: file.path, status: file.status, oldPath: file.oldPath })),
      skipped: change.skipped,
      added: change.added,
      deleted: change.deleted,
    },
    model: describeModels(config.review.models),
    minConfidence: synthesis.minConfidence,
    counts: synthesis.counts,
    issues: synthesis.issues,
    leftOut: synthesis.leftOut,
    reviewers: result.reviewers.map((r) => ({
      reviewer: r.reviewer,
      model: result.prepared.plans[r.reviewer].model,
      ok: r.ok,
      error: r.error,
      findings: r.findings.length,
      dropped: r.dropped,
      toolCalls: r.toolCalls,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costUsd: r.costUsd,
      durationMs: r.durationMs,
    })),
    searchAvailable: result.searchAvailable,
    costUsd: result.costUsd,
    durationMs: result.durationMs,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The project's way, item W8: the style check. Plain code compares the lines a change adds with the habits a person
// approved for the project, and writes at most one small note per file and habit, under "Style", apart from the
// reviewers' issues. A habit only suggested, or rejected, is never checked; nor is a change too small to tell.

export interface StyleNote {
  file: string;
  /** The habit it is about: indentation, quotes, semicolons, fileNames or lineLength. */
  habit: string;
  /** What the change does, in plain words. */
  says: string;
  /** The approved rule it does not follow. */
  rule: string;
}

/** Fewer indented new lines than this say too little about a file's indentation to judge it. */
const STYLE_MIN_INDENTED = 4;

/** The style notes of a change, one per file and habit at most. Pure. */
export function styleNotes(files: readonly DiffFile[], rules: readonly WayRule[]): StyleNote[] {
  const notes: StyleNote[] = [];
  for (const file of files) {
    if (file.binary || file.status === "deleted") continue;
    const language = languageOf(file.path);
    if (!language) continue;
    const approved = new Map(rules.filter((r) => r.habit?.language === language).map((r) => [r.habit!.name, r]));
    if (approved.size === 0) continue;
    const added = file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.text));
    const note = (habit: string, says: string): void => void notes.push({ file: file.path, habit, says, rule: approved.get(habit)!.text });
    const style = lineStyle(added, language);

    const indentation = approved.get("indentation")?.habit?.value;
    if (indentation && style.indentedWithTabs + style.indentedWithSpaces >= STYLE_MIN_INDENTED) {
      if (indentation === "tabs" && style.indentedWithSpaces > style.indentedWithTabs) note("indentation", `${style.indentedWithSpaces} new lines are indented with spaces`);
      else if (indentation !== "tabs" && style.indentedWithTabs > style.indentedWithSpaces) note("indentation", `${style.indentedWithTabs} new lines are indented with tabs`);
      else if (indentation !== "tabs") {
        const found = fileIndentation(added).style;
        if (found && found !== "tabs" && found !== indentation) note("indentation", `its new lines are indented with ${found}`);
      }
    }
    const quotes = approved.get("quotes")?.habit?.value;
    const other = quotes === "single" ? style.double : style.single;
    const same = quotes === "single" ? style.single : style.double;
    if (quotes && other >= 2 && other > same) note("quotes", `${other} new strings use ${quotes === "single" ? "double" : "single"} quotes`);
    const semicolons = approved.get("semicolons")?.habit?.value;
    if (semicolons === "no" && style.withSemicolon > style.withoutSemicolon) note("semicolons", `${style.withSemicolon} new statements end with a semicolon`);
    if (semicolons === "yes" && style.withoutSemicolon > style.withSemicolon) note("semicolons", `${style.withoutSemicolon} new statements have no semicolon`);
    const names = approved.get("fileNames")?.habit?.value;
    const nameCase = file.status === "added" ? nameCaseOf(file.path) : undefined;
    if (names && nameCase && nameCase !== names) note("fileNames", `the new file is named in ${nameCase}`);
    const limit = Number(approved.get("lineLength")?.habit?.value);
    const long = limit > 0 ? added.filter((l) => l.replace(/\r$/, "").length > limit).length : 0;
    if (long > 0) note("lineLength", `${long} new line${long === 1 ? " is" : "s are"} longer than ${limit} characters`);
  }
  return notes;
}

/** The "Style" part of the review's Markdown; empty when there is no note. */
export function styleMarkdown(notes: readonly StyleNote[]): string {
  if (notes.length === 0) return "";
  return [
    "",
    "## Style",
    "",
    "Small notes from plain code, not counted above: the change's new lines against how this project writes code, as you approved it.",
    "",
    ...notes.map((n) => `- \`${n.file}\`: ${n.says}. Approved: ${n.rule}`),
    "",
  ].join("\n");
}
