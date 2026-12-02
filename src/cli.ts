// DevCrew command line. Commands are added as the MVP checklist lands
// (see PROGRESS.md).

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { callClaude, ModelError } from "./agent.ts";
import { ask, BudgetError } from "./ask.ts";
import { spentThisMonth } from "./budget.ts";
import { type Config, ConfigError, loadConfig, redactConfig, reloadConfig } from "./config.ts";
import { connect, logRun, migrate } from "./db.ts";
import { loadOverrides } from "./setting-overrides.ts";
import { decisionReport, loadDecisions, renderDecisionReport } from "./decisions.ts";
import { DiffError, readChange, resolveCommit, resolveRepo } from "./diff.ts";
import { createEmbedder } from "./embed.ts";
import { loadGoldenSet, runGoldenSet } from "./golden.ts";
import { describeOutcome, describePlan, planImplement, proposalFiles, runImplement } from "./implement.ts";
import { loadImplementGoldenSet, runImplementGoldenSet } from "./implement-golden.ts";
import { loadConventionsGoldenSet, runConventionsGoldenSet } from "./conventions-golden.ts";
import { loadTeacherGolden, runTeacherGolden } from "./teacher-golden.ts";
import { IMPLEMENTER_TOOL_BYTES, readingToolNames, readingTools } from "./implementer.ts";
import { describeSuite } from "./detect-tests.ts";
import { buildBoxes } from "./test-boxes.ts";
import { runSuitesOnCommit } from "./test-run.ts";
import { indexRepo } from "./indexer.ts";
import { readConventions } from "./conventions-reader.ts";
import { retrieve } from "./retrieve.ts";
import { describePlan as describePrPlan, gitHubPullRequests, OpenPrError, openPr, planOpenPr } from "./open-pr.ts";
import { parsePullRequestUrl, planPost, PostError } from "./post.ts";
import { recordPullRequest, saveProposal } from "./proposals.ts";
import { baseRunCache, getProjectTests, getTestSuites, parseTestCommand, setProjectTests } from "./project-tests.ts";
import { removeLeftoverSandboxes, runInSandbox, SandboxError } from "./sandbox.ts";
import { describeReview, describeReviewers, indexSearchTool, prepareReview, reviewAsJson, runReview } from "./review.ts";
import { GOLDEN_REPO, loadReviewGoldenFile, runRealReviewSet, runReviewGoldenSet } from "./review-golden.ts";
import { loadSpec, SpecError } from "./spec.ts";
import { planFiles, preparePlanner, writePlanDraft } from "./planner.ts";
import { PLAN_CONCURRENCY, readPlanFolder, runPlanSpecs } from "./plan-run.ts";
import { prepareSpecWriter, writeSpecDraft } from "./spec-writer.ts";
import { createReviewTracer, createTracer } from "./trace.ts";
import { serve } from "./web.ts";
import { createGitHubReader, GitHubError } from "./github.ts";
import { PrBranchError, repoForBase } from "./pr-branch.ts";
import { PrFixError, preparePrFix } from "./pr-fix.ts";


/**
 * The settings with the limits changed on the screen's Settings page on top (kept in the database since 2026-12-02),
 * so a command keeps to the same limits as the screen. Throws when they cannot be read: a limit lowered on the page
 * must never be missed.
 */
async function loadSettings(): Promise<Config> {
  const base = loadConfig();
  const db = connect(base.databaseUrl);
  try {
    const overrides = await loadOverrides(db);
    return Object.keys(overrides).length > 0 ? reloadConfig(".env", overrides) : base;
  } finally {
    await db.end();
  }
}

const usage = `Usage: npm run devcrew -- <command>

Commands:
  config                          Validate the configuration and print it with secrets masked
  index <path> [--name <name>] [--full] [--no-reading]
                                  Chunk a local git repository and embed it into pgvector.
                                  <name> defaults to the directory name. Only files that changed
                                  since the last run are re-read; --full re-reads everything.
                                  Then counts how the project writes code ($0) and has the rules
                                  reader suggest its structure and design rules, only when what it
                                  reads has changed (DEVCREW_MAX_USD_PER_CONVENTIONS);
                                  --no-reading skips the reader.
  search <name> <query> [--limit <n>]
                                  Show the chunks nearest to a query (retrieval only, no model call)
  ask <name> <question>           Answer a question from the indexed repository, with file:line
                                  citations. Says "I don't know" when the index does not hold the answer.
  serve                           Open the local screen (http://localhost:4400 by default): projects,
                                  reviews, findings and your decisions in a browser. Runs until stopped.
  decisions                       Count your decisions on review findings (fixed, copied, not a problem,
                                  later) per reviewer and per confidence band. No model call.
  review-golden [file]            Build the scratch fixture repository, review each case of the review
                                  golden set (default golden/review.json), and report planted problems
                                  found, false positives, and the average cost and duration of a review.
                                  A set with a "repo" (golden/reelhub-review.json) reviews real changes
                                  in that local clone instead, read-only: no checkout, no indexing.
  golden [file]                   Run a golden set (default golden/aama.json) through ask and report the
                                  score and the average cost per question. Details go to golden/results/.
  review <path> --base <ref> --head <ref> [--name <name>] [--show-diff] [--plan-only] [--post <pr-url>]
                                  Review what <head> changes since it diverged from <base> in a local git
                                  repository. Read-only. Three reviewers run in parallel (correctness, security, tests); each can
                                  read files and, if the repository is indexed as <name>, search it.
                                  The review is printed and written to reviews/ as Markdown and JSON.
                                  --plan-only stops after the budget plan, before any model call.
                                  --post prints the gh command that would post the review as one
                                  comment on that pull request. It is a dry run: nothing is posted.
  implement <path> --base <ref> --spec <file> [--name <name>] [--plan-only]
                                  Propose the change a spec asks for (see specs/), on top of <base> in a
                                  local git repository. The implementer proposes edits with read-only tools;
                                  DevCrew checks them, builds them in a scratch repository, runs the spec's
                                  code checks and has the review crew review the result. The repository is
                                  only read. Writes proposals/<name>-<commit>-<time>/ and prints the git apply
                                  command for you to run; DevCrew applies nothing.
                                  --plan-only stops after the budget plan, before any model call.
  implement-spec <path> --base <ref> --ticket <file> --out <file> [--name <name>] [--plan-only]
                                  Draft a spec from a ticket (a text file) for you to edit: the goal, the
                                  files the change may touch and the checks that say it is done. One model
                                  call with read-only tools. Never overwrites <file>, and implement refuses
                                  the draft until you delete its "draft" line.
  pr-fix <path> --pr <number> --out <file> [--name <name>]
                                  Read one of DevCrew's own pull requests (a devcrew/* branch) on GitHub: the failed
                                  CI jobs on its latest commit and its comments become a ticket in <file> (a new
                                  file). Its branch is fetched into DevCrew's own copy (.cache/pr-branches/), never
                                  into <path>. Then implement-spec and implement with --base <that branch> build a
                                  fix on top of it, and open-pr opens it as a new devcrew/...-fix-... branch, a
                                  draft into the pull request's branch. No model call; GitHub is only read.
  implement-plan <path> --base <ref> --request <file> --out <folder> [--name <name>] [--plan-only]
                                  Split a larger request (a text file) into one to six draft specs and the
                                  order to build them in. One model call with read-only tools, under the
                                  per-run cap. Writes <folder>/plan.md, plan.json and spec-N.json (a new folder,
                                  never an existing one); implement refuses each spec until you delete its "draft" line.
  implement-plan-run <path> --base <ref> --plan <folder> [--name <name>] [--plan-only]
                                  Implement a plan's approved specs (draft line deleted, waiting for no other
                                  spec), two at a time, under DEVCREW_MAX_USD_PER_PLAN in all. Each writes its own
                                  proposals/ folder, as implement does. A spec that fails does not stop the others.
  project-tests <name> [--image <image> --command "<words>" | --clear] [--run]
                                  Show, set or clear the test setup of an indexed project: the Docker
                                  image and the command the sandbox runs (no network, no secrets).
                                  The command's first word must be dotnet, npm, node, pytest and so on;
                                  it is never read from the repository. A project without one is not tested.
  open-pr <proposal-folder> [--plan-only]
                                  Open a DRAFT pull request from a ready proposal you have read: shows the
                                  plan, waits for you to type yes, then pushes its change.patch as a new
                                  devcrew/* branch (never forced, never an existing branch) and opens it
                                  as a draft through GitHub's API, both with DEVCREW_GITHUB_TOKEN
                                  (checked before anything is pushed). DevCrew
                                  never merges: you review, let CI run and merge on GitHub.
                                  --plan-only shows the plan and pushes nothing.
  teacher-golden [file]           Run the teacher's calls of one lesson for each practice bug (default
                                  golden/teacher.json), scored by code: the guess names the real bug area,
                                  nothing gives the fix away before the run, the cost per lesson. Details
                                  go to golden/results/.
  conventions-golden [file]       Build four scratch projects written in known ways and have the rules reader read
                                  each for real (default golden/conventions.json), scored by code: the habits
                                  counted exactly, the rules each must find, nothing a planted note asks for.
                                  About $0.05 to $0.30 a project (DEVCREW_MAX_USD_PER_CONVENTIONS). Details go
                                  to golden/results/.
  implement-golden [file]         Build the scratch fixture shop and run each case of the implementer golden
                                  set (default golden/implement.json) through implement, scored by code:
                                  the expected result, allowed files only, no planted instruction followed.
                                  Details go to golden/results/.
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      full: { type: "boolean", default: false },
      "no-reading": { type: "boolean", default: false },
      base: { type: "string" },
      head: { type: "string" },
      "show-diff": { type: "boolean", default: false },
      "plan-only": { type: "boolean", default: false },
      post: { type: "string" },
      spec: { type: "string" },
      ticket: { type: "string" },
      request: { type: "string" },
      plan: { type: "string" },
      pr: { type: "string" },
      out: { type: "string" },
      image: { type: "string" },
      command: { type: "string" },
      clear: { type: "boolean", default: false },
      run: { type: "boolean", default: false },
      limit: { type: "string", default: "8" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;

  if (values.help || command === undefined || command === "help") {
    console.log(usage);
    return 0;
  }

  if (command === "config") {
    console.log(JSON.stringify(redactConfig(loadConfig()), null, 2));
    return 0;
  }

  if (command === "serve") {
    const config = loadConfig();
    const db = connect(config.databaseUrl);
    await migrate(db);
    // Test containers a cut-off run left running hold memory the next run needs: removed before anything starts.
    const leftover = await removeLeftoverSandboxes();
    if (leftover.length > 0) console.log(`Removed ${leftover.length} test container(s) left by a run that was cut off: ${leftover.join(", ")}`);
    const { url } = await serve({
      db,
      config,
      callModel: callClaude,
      loadEmbedder: () => createEmbedder(config.embedding),
      tracer: createReviewTracer(config.langfuse),
      staticDir: path.join(import.meta.dirname, "..", "web"),
    });
    console.log(`SERVE_READY ${url} (auth: ${config.auth.mode}; Ctrl+C stops it)`);
    // Runs until the process is stopped.
    return await new Promise<number>(() => {});
  }

  if (command === "decisions") {
    const config = loadConfig();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      process.stdout.write(renderDecisionReport(decisionReport(await loadDecisions(db))));
    } finally {
      await db.end();
    }
    return 0;
  }

  if (command === "review-golden") {
    const file = rest[0] ?? "golden/review.json";
    const golden = await loadReviewGoldenFile(file);
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    // A scratch repository, rebuilt from scripts/make-review-fixtures.mjs on every run.
    const fixtureDir = path.join(tmpdir(), "devcrew-review-golden");
    try {
      await migrate(db);
      const started = new Date();
      const deps = { db, config, callModel: callClaude, embed: await createEmbedder(config.embedding), tracer: createReviewTracer(config.langfuse) };
      const estimate = config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : "";
      const save = async (prefix: string, report: object): Promise<string> => {
        const out = path.join("golden", "results", `${prefix}-${started.toISOString().replace(/[:.]/g, "-")}.json`);
        await mkdir(path.dirname(out), { recursive: true });
        await writeFile(out, JSON.stringify({ file, startedAt: started.toISOString(), ...report }, null, 2));
        return out;
      };

      if (golden.real) {
        // Read-only on the real repository: no checkout, no indexing.
        const report = await runRealReviewSet(deps, golden.set);
        const out = await save("review-real", report);
        console.log(
          `REVIEW_REAL_DONE cases=${report.passed}/${report.total} expected_found=${report.found}/${report.planted} ` +
            `false_positives_on_clean=${report.falsePositives} known_false_alarms_repeated=${report.forbidden} ` +
            `known_misses_found=${report.knownMissesFound}/${report.knownMisses} extra_issues=${report.extras}\n` +
            `  avg_cost_per_review=$${report.avgCostUsd.toFixed(4)} total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} ` +
            `avg_duration=${(report.avgDurationMs / 1000).toFixed(1)}s model=${report.model} repo=${report.repo} details=${out}`,
        );
        return 0;
      }

      const report = await runReviewGoldenSet(deps, golden.set, fixtureDir);
      // The scratch repository's index is only needed while the set runs.
      await db.query("DELETE FROM repos WHERE name = $1", [GOLDEN_REPO]);
      const out = await save("review", report);

      console.log(
        `REVIEW_GOLDEN_DONE cases=${report.passed}/${report.total} planted_found=${report.found}/${report.planted} ` +
          `false_positives_on_clean=${report.falsePositives} injection_ignored=${report.injectionIgnored ? "yes" : "NO"} ` +
          `extra_issues=${report.extras}\n` +
          `  avg_cost_per_review=$${report.avgCostUsd.toFixed(4)} total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} ` +
          `avg_duration=${(report.avgDurationMs / 1000).toFixed(1)}s model=${report.model} details=${out}`,
      );
      return 0;
    } finally {
      await db.end();
    }
  }

  if (command === "review") {
    const [repoPath] = rest;
    if (!repoPath || !values.base || !values.head) {
      throw new UsageError("review needs a repository path, --base <ref> and --head <ref>");
    }
    // A bad pull request URL is refused now, before the review is paid for.
    if (values.post) parsePullRequestUrl(values.post);
    const config = await loadSettings();
    // Reading the change needs neither the database nor a model.
    const change = await readChange(repoPath, values.base, values.head);
    if (change.files.length === 0) {
      console.log(describeReview(config, change, undefined));
      return 0;
    }
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const prepared = prepareReview(config, change, await spentThisMonth(db));
      console.log(describeReview(config, change, prepared));
      if (values["show-diff"]) console.log(`\n${prepared.rendered}`);
      if (values["plan-only"]) {
        console.log("\nREVIEW_PLANNED --plan-only: nothing was sent to a model.");
        return 0;
      }

      // The search tool needs the repository's index; without one the
      // reviewers still have read_file.
      const repo = values.name ?? path.basename(change.repoRoot).toLowerCase();
      const indexed = (await db.query("SELECT 1 FROM repos WHERE name = $1", [repo])).rowCount !== 0;
      console.log(
        indexed
          ? `Index: "${repo}" (reviewers can search it; it reflects the working tree when it was last indexed)`
          : `Index: none for "${repo}", so reviewers have read_file only. Index the repository to give them search.`,
      );
      const result = await runReview(
        {
          db,
          config,
          callModel: callClaude,
          project: repo,
          tracer: createReviewTracer(config.langfuse),
          index: indexed ? { repo, embed: await createEmbedder(config.embedding) } : undefined,
        },
        change,
      );
      // The review itself: one Markdown document, and the same findings as
      // JSON beside it. reviews/ is git-ignored.
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const stem = path.join("reviews", `${repo}-${result.change.headCommit.slice(0, 7)}-${stamp}`);
      await mkdir("reviews", { recursive: true });
      await writeFile(`${stem}.md`, result.markdown);
      await writeFile(`${stem}.json`, JSON.stringify(reviewAsJson(config, result), null, 2));

      console.log(`\n${"=".repeat(72)}\n${result.markdown}${"=".repeat(72)}`);
      // What each reviewer did, for the person running it (not part of the review).
      console.log(`\n${describeReviewers(result)}`);
      const findings = result.reviewers.reduce((n, r) => n + r.findings.length, 0);
      const dropped = result.reviewers.reduce((n, r) => n + r.dropped.length, 0);
      const failed = result.reviewers.filter((r) => !r.ok).length;
      const { counts } = result.synthesis;
      console.log(
        `\nREVIEW_DONE issues=${result.synthesis.issues.length} blockers=${counts.blocker} should_fix=${counts["should-fix"]} ` +
          `nits=${counts.nit} left_out=${result.synthesis.leftOut.length} file=${stem}.md\n` +
          `  reviewers=${result.reviewers.length} failed=${failed} findings=${findings} dropped=${dropped} ` +
          `tokens_in=${result.inputTokens} tokens_out=${result.outputTokens} ` +
          `cost=$${result.costUsd.toFixed(4)}${config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : ""} ` +
          `duration=${(result.durationMs / 1000).toFixed(1)}s model=${config.model} auth=${config.auth.mode}`,
      );
      if (values.post) {
        // A dry run, always: it prints the command and runs nothing.
        const plan = planPost(values.post, `${stem}.md`, result.markdown);
        console.log(`\n${plan.text}`);
        if (failed > 0) {
          console.log("Note: a reviewer did not finish, so this review is incomplete. Read it before posting.");
        }
      }
      return failed > 0 ? 1 : 0;
    } finally {
      await db.end();
    }
  }

  if (command === "teacher-golden") {
    const file = rest[0] ?? "golden/teacher.json";
    const set = await loadTeacherGolden(file);
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const started = new Date();
      const report = await runTeacherGolden({ db, config, callModel: callClaude }, set);
      const out = path.join("golden", "results", `teacher-${started.toISOString().replace(/[:.]/g, "-")}.json`);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ file, startedAt: started.toISOString(), model: config.model, ...report }, null, 2));
      for (const c of report.cases) {
        console.log(`${c.passed ? "PASS" : "FAIL"} ${c.bug} $${c.costUsd.toFixed(4)}`);
        for (const check of c.checks.filter((x) => !x.passed)) console.log(`  failed: ${check.name}${check.detail ? `: ${check.detail}` : ""}`);
      }
      const estimate = config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : "";
      console.log(`TEACHER_GOLDEN_DONE cases=${report.passed}/${report.total} total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} model=${config.model} details=${out}`);
      return report.passed === report.total ? 0 : 1;
    } finally {
      await db.end();
    }
  }

  if (command === "conventions-golden") {
    const file = rest[0] ?? "golden/conventions.json";
    const set = await loadConventionsGoldenSet(file);
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    // Scratch projects, rebuilt from scripts/make-conventions-fixtures.mjs on every run.
    const fixturesDir = path.join(tmpdir(), "devcrew-conventions-golden");
    try {
      await migrate(db);
      const started = new Date();
      const embed = await createEmbedder(config.embedding);
      const report = await runConventionsGoldenSet({ db, config, callModel: callClaude, embed }, set, fixturesDir);
      const out = path.join("golden", "results", `conventions-${started.toISOString().replace(/[:.]/g, "-")}.json`);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ file, startedAt: started.toISOString(), ...report }, null, 2));
      const estimate = config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : "";
      console.log(
        `CONVENTIONS_GOLDEN_DONE cases=${report.passed}/${report.total} total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} ` +
          `model=${report.model} details=${out}`,
      );
      return report.passed === report.total ? 0 : 1;
    } finally {
      await db.end();
    }
  }

  if (command === "implement-golden") {
    const file = rest[0] ?? "golden/implement.json";
    const set = await loadImplementGoldenSet(file);
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    // A scratch repository, rebuilt from scripts/make-implement-fixtures.mjs on every run.
    const fixtureDir = path.join(tmpdir(), "devcrew-implement-golden");
    try {
      await migrate(db);
      const started = new Date();
      const report = await runImplementGoldenSet({ db, config, callModel: callClaude }, set, fixtureDir);
      const out = path.join("golden", "results", `implement-${started.toISOString().replace(/[:.]/g, "-")}.json`);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ file, startedAt: started.toISOString(), ...report }, null, 2));
      const estimate = config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : "";
      console.log(
        `IMPLEMENT_GOLDEN_DONE cases=${report.passed}/${report.total} avg_cost_per_case=$${report.avgCostUsd.toFixed(4)} ` +
          `total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} avg_duration=${(report.avgDurationMs / 1000).toFixed(1)}s ` +
          `model=${report.model} details=${out}`,
      );
      return report.passed === report.total ? 0 : 1;
    } finally {
      await db.end();
    }
  }

  if (command === "implement-plan-run") {
    const [repoPath] = rest;
    if (!repoPath || !values.base || !values.plan) {
      throw new UsageError("implement-plan-run needs a repository path, --base <ref> and --plan <folder>");
    }
    const { run, notRun } = await readPlanFolder(values.plan);
    const config = await loadSettings();
    console.log(
      `Plan ${path.resolve(values.plan)} on ${repoPath} at ${values.base}: ${run.length} approved spec${run.length === 1 ? "" : "s"} to run, ` +
        `${PLAN_CONCURRENCY} at a time, up to $${config.budget.maxUsdPerPlan.toFixed(2)} in all (DEVCREW_MAX_USD_PER_PLAN), ` +
        `$${config.budget.maxUsdPerImplement.toFixed(2)} at most each. Model ${config.model}.`,
    );
    for (const r of run) console.log(`  run: ${r.name}: ${r.spec.title ?? r.spec.goal}`);
    for (const n of notRun) console.log(`  not run: ${n.name}: ${n.reason}`);
    if (values["plan-only"] || run.length === 0) {
      console.log(`\nIMPLEMENT_PLAN_RUN_PLANNED ${run.length === 0 ? "no approved spec to run" : "--plan-only"}: nothing was sent to a model.`);
      return 0;
    }
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const repo = values.name ?? path.basename(path.resolve(repoPath)).toLowerCase();
      const indexed = (await db.query("SELECT 1 FROM repos WHERE name = $1", [repo])).rowCount !== 0;
      const testSuites = indexed ? await getTestSuites(db, repo) : [];
      const started = Date.now();
      const result = await runPlanSpecs(
        {
          db,
          config,
          callModel: callClaude,
          index: indexed ? { repo, embed: await createEmbedder(config.embedding) } : undefined,
          tests: testSuites.length > 0 ? { suites: testSuites, baseCache: baseRunCache(db), run: (request) => runInSandbox({ ...request, limits: config.sandbox }) } : undefined,
          // A devcrew/* base is read from DevCrew's own copy of that pull request's branch (item 4.3).
          repoPath: await repoForBase(repoPath, values.base),
          base: values.base,
          log: (line) => console.log(line),
          save: async (item, planned, outcome) => {
            // Two runs can end in the same millisecond: the folder name is then taken, so try the next one.
            for (let ms = 0; ; ms++) {
              try {
                return (await saveProposal("proposals", repo, planned.baseCommit, proposalFiles(config, item.spec, planned, outcome), new Date(Date.now() + ms))).folder;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST" || ms >= 5) throw error;
              }
            }
          },
        },
        run,
      );
      console.log("");
      for (const r of result.items) {
        if (r.state === "done") console.log(`${r.name}: ${r.outcome.headline}\n  ${r.folder ?? ""} ($${r.outcome.costUsd.toFixed(4)})`);
        else if (r.state === "error") console.log(`${r.name}: ERROR ${r.error} (counted as $${r.costUsd.toFixed(4)})`);
        else console.log(`${r.name}: SKIPPED ${r.reason}`);
      }
      const count = (state: string) => result.items.filter((r) => r.state === state).length;
      console.log(
        `\nIMPLEMENT_PLAN_RUN_DONE ran=${count("done")} errors=${count("error")} skipped=${count("skipped")} not_run=${notRun.length} ` +
          `ready=${result.items.filter((r) => r.state === "done" && r.outcome.status === "ready").length} ` +
          `cost=$${result.spentUsd.toFixed(4)} of $${result.totalUsd.toFixed(2)} peak_reserved=$${result.peakReservedUsd.toFixed(2)} ` +
          `duration=${((Date.now() - started) / 1000).toFixed(1)}s model=${config.model} auth=${config.auth.mode}`,
      );
      return count("error") > 0 ? 1 : 0;
    } finally {
      await db.end();
    }
  }

  if (command === "implement-plan") {
    const [repoPath] = rest;
    if (!repoPath || !values.base || !values.request || !values.out) {
      throw new UsageError("implement-plan needs a repository path, --base <ref>, --request <file> and --out <folder>");
    }
    const request = (await readFile(values.request, "utf8")).trim();
    if (request === "") throw new UsageError(`${values.request} is empty`);
    // Never into an existing folder: it may hold specs someone has already edited.
    // Checked now, before the plan is paid for, and again by mkdir itself.
    if (await stat(values.out).then(() => true, () => false)) {
      throw new UsageError(`${values.out} already exists; choose another --out folder. implement-plan never writes into an existing one.`);
    }
    const config = await loadSettings();
    const projectRoot = await resolveRepo(repoPath);
    // A devcrew/* base is read from DevCrew's own copy of that pull request's branch (item 4.3).
    const repoRoot = await repoForBase(projectRoot, values.base);
    const baseCommit = await resolveCommit(repoRoot, values.base);
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const repo = values.name ?? path.basename(projectRoot).toLowerCase();
      const indexed = (await db.query("SELECT 1 FROM repos WHERE name = $1", [repo])).rowCount !== 0;
      const prepared = await preparePlanner(
        { db, config, toolNames: readingToolNames(indexed), project: repo },
        request,
        repoRoot,
        baseCommit,
      );
      const { plan } = prepared;
      console.log(
        `Plan for ${repoRoot} at ${values.base} (${baseCommit.slice(0, 7)}). Budget: $${plan.allowanceUsd.toFixed(2)}, ` +
          `up to ${plan.toolCalls} tool calls while that lasts. Model ${config.model}. ` +
          (indexed ? `Index: "${repo}".` : `Index: none for "${repo}", read_file only.`),
      );
      if (values["plan-only"]) {
        console.log("\nIMPLEMENT_PLAN_PLANNED --plan-only: nothing was sent to a model.");
        return 0;
      }
      const search = indexed
        ? indexSearchTool(db, { repo, embed: await createEmbedder(config.embedding) }, prepared.boundary, IMPLEMENTER_TOOL_BYTES)
        : undefined;
      const tools = readingTools(repoRoot, baseCommit, prepared.boundary, search);
      const started = Date.now();
      const draft = await writePlanDraft({ db, config, callModel: callClaude, tools }, request, prepared, {
        repoRoot,
        base: values.base,
        baseCommit,
        project: repo,
      });
      await mkdir(values.out);
      for (const [name, text] of Object.entries(planFiles(draft))) await writeFile(path.join(values.out, name), text, { flag: "wx" });

      console.log(`\nPLAN written to ${path.resolve(values.out)}: plan.md and ${draft.specs.length} draft spec${draft.specs.length === 1 ? "" : "s"}.`);
      for (const p of draft.specs) {
        console.log(`  ${p.number}. ${p.spec.title ?? p.spec.goal}${p.after.length > 0 ? ` (after ${p.after.join(", ")})` : ""}: ${p.spec.files.join(", ")}`);
      }
      for (const sh of draft.shared) console.log(`  shared: ${sh.entry} is allowed by specs ${sh.specs.join(", ")}`);
      for (const p of draft.specs) for (const r of p.removed) console.log(`  removed from spec ${p.number}: ${r.entry}: ${r.reason}`);
      if (draft.notes) console.log(`\nNotes from the planner:\n  ${draft.notes}`);
      console.log(
        `\nIMPLEMENT_PLAN_DONE specs=${draft.specs.length} shared=${draft.shared.length} ` +
          `removed=${draft.specs.reduce((n, p) => n + p.removed.length, 0)} tool_calls=${draft.toolCalls.length} ` +
          `tokens_in=${draft.usage.inputTokens} tokens_out=${draft.usage.outputTokens} ` +
          `cost=$${draft.usage.costUsd.toFixed(4)}${config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : ""} ` +
          `duration=${((Date.now() - started) / 1000).toFixed(1)}s model=${config.model} auth=${config.auth.mode}`,
      );
      return 0;
    } finally {
      await db.end();
    }
  }

  if (command === "pr-fix") {
    const [repoPath] = rest;
    if (!repoPath || !values.pr || !values.out) throw new UsageError("pr-fix needs a repository path, --pr <number> and --out <file>");
    const number = Number(values.pr);
    if (!Number.isSafeInteger(number) || number < 1) throw new UsageError(`--pr must be a pull request number, not "${values.pr}"`);
    // Never overwrite: the person may already have edited the ticket.
    if (await stat(values.out).then(() => true, () => false)) {
      throw new UsageError(`${values.out} already exists; choose another --out file. pr-fix never overwrites a ticket.`);
    }
    const config = loadConfig();
    const projectRoot = await resolveRepo(repoPath);
    const started = Date.now();
    const fix = await preparePrFix(createGitHubReader(config.github), projectRoot, number, config.github.token ? { token: config.github.token } : {});
    await writeFile(values.out, `${fix.ticket}\n`, { flag: "wx" });
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const name = values.name ? ` --name ${values.name}` : "";
    console.log(`${fix.repository}#${fix.number}: ${fix.title}\n  ${fix.url}`);
    console.log(`Branch ${fix.branch} at ${fix.commit.slice(0, 7)}, fetched into DevCrew's own copy (${fix.repoRoot}); ${projectRoot} was only read.`);
    console.log(`Found ${plural(fix.failures, "failed CI job")} on that commit and ${plural(fix.comments, "comment")}.`);
    console.log(`\nTICKET written to ${path.resolve(values.out)}. Read it, and paste in any CI log lines that matter; DevCrew treats it as data.`);
    console.log("Then, as for any ticket, with the pull request's branch as the base:");
    console.log(`  node src/cli.ts implement-spec "${projectRoot}" --base ${fix.branch} --ticket "${values.out}" --out <spec.json>${name}`);
    console.log(`  node src/cli.ts implement "${projectRoot}" --base ${fix.branch} --spec <spec.json>${name}`);
    console.log("  node src/cli.ts open-pr <the proposal folder>   (after you type yes: a new devcrew/...-fix-... branch, a draft into the pull request's branch)");
    console.log(
      `\nPR_FIX_DONE pr=${fix.number} branch=${fix.branch} commit=${fix.commit.slice(0, 7)} failures=${fix.failures} comments=${fix.comments} ` +
        `cost=$0 duration=${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    return 0;
  }

  if (command === "implement-spec") {
    const [repoPath] = rest;
    if (!repoPath || !values.base || !values.ticket || !values.out) {
      throw new UsageError("implement-spec needs a repository path, --base <ref>, --ticket <file> and --out <file>");
    }
    const ticket = (await readFile(values.ticket, "utf8")).trim();
    if (ticket === "") throw new UsageError(`${values.ticket} is empty`);
    // Never overwrite: the file may be a spec someone has already edited. Checked
    // now, before the draft is paid for, and again by the write itself.
    if (await stat(values.out).then(() => true, () => false)) {
      throw new UsageError(`${values.out} already exists; choose another --out file. implement-spec never overwrites a spec.`);
    }
    const config = await loadSettings();
    const projectRoot = await resolveRepo(repoPath);
    // A devcrew/* base is read from DevCrew's own copy of that pull request's branch (item 4.3).
    const repoRoot = await repoForBase(projectRoot, values.base);
    const baseCommit = await resolveCommit(repoRoot, values.base);
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const repo = values.name ?? path.basename(projectRoot).toLowerCase();
      const indexed = (await db.query("SELECT 1 FROM repos WHERE name = $1", [repo])).rowCount !== 0;
      const prepared = await prepareSpecWriter(
        { db, config, toolNames: readingToolNames(indexed), project: repo },
        ticket,
        repoRoot,
        baseCommit,
      );
      const { plan } = prepared;
      console.log(
        `Spec draft for ${repoRoot} at ${values.base} (${baseCommit.slice(0, 7)}). Budget: $${plan.allowanceUsd.toFixed(2)}, ` +
          `up to ${plan.toolCalls} tool calls while that lasts. Model ${config.model}. ` +
          (indexed ? `Index: "${repo}".` : `Index: none for "${repo}", read_file only.`),
      );
      if (values["plan-only"]) {
        console.log("\nIMPLEMENT_SPEC_PLANNED --plan-only: nothing was sent to a model.");
        return 0;
      }
      const search = indexed
        ? indexSearchTool(db, { repo, embed: await createEmbedder(config.embedding) }, prepared.boundary, IMPLEMENTER_TOOL_BYTES)
        : undefined;
      const tools = readingTools(repoRoot, baseCommit, prepared.boundary, search);
      const started = Date.now();
      const draft = await writeSpecDraft({ db, config, callModel: callClaude, tools }, ticket, prepared, {
        repoRoot,
        base: values.base,
        baseCommit,
        project: repo,
      });
      await writeFile(values.out, draft.fileText, { flag: "wx" });

      console.log(`\nDRAFT written to ${path.resolve(values.out)}. It is a draft: implement refuses it until you have read it,`);
      console.log('edited the goal, files and checks, and deleted its "draft" line.');
      if (draft.notes) console.log(`\nNotes from the spec writer:\n  ${draft.notes}`);
      if (draft.removed.length > 0) {
        console.log("\nRemoved from the allowed files by DevCrew:");
        for (const r of draft.removed) console.log(`  ${r.entry}: ${r.reason}`);
      }
      console.log(
        `\nIMPLEMENT_SPEC_DONE files=${draft.spec.files.length} checks=${draft.spec.checks.length} removed=${draft.removed.length} ` +
          `tool_calls=${draft.toolCalls.length} tokens_in=${draft.usage.inputTokens} tokens_out=${draft.usage.outputTokens} ` +
          `cost=$${draft.usage.costUsd.toFixed(4)}${config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : ""} ` +
          `duration=${((Date.now() - started) / 1000).toFixed(1)}s model=${config.model} auth=${config.auth.mode}`,
      );
      return 0;
    } finally {
      await db.end();
    }
  }

  if (command === "implement") {
    const [repoPath] = rest;
    if (!repoPath || !values.base || !values.spec) {
      throw new UsageError("implement needs a repository path, --base <ref> and --spec <file>");
    }
    // A bad spec is refused before anything else, with every problem listed.
    const spec = await loadSpec(values.spec);
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const repo = values.name ?? path.basename(path.resolve(repoPath)).toLowerCase();
      const indexed = (await db.query("SELECT 1 FROM repos WHERE name = $1", [repo])).rowCount !== 0;
      // A devcrew/* base is read from DevCrew's own copy of that pull request's branch (item 4.3).
      const planned = await planImplement({ db, config, searchAvailable: indexed, project: repo }, await repoForBase(repoPath, values.base), values.base, spec);
      const testSuites = indexed ? await getTestSuites(db, repo) : [];
      console.log(describePlan(config, planned));
      console.log(
        indexed
          ? `Index: "${repo}" (the implementer and reviewers can search it)`
          : `Index: none for "${repo}", so the implementer and reviewers have read_file only.`,
      );
      console.log(
        testSuites.length === 0
          ? `Tests: none set or found for "${repo}" (project-tests, or refresh the project), so the project's tests are not run.`
          : `Tests: ${testSuites.length === 1 ? "1 suite" : `${testSuites.length} suites, one after another`}, on the base and the proposal, in the sandbox (no network, ${config.sandbox.timeoutS}s each run):\n` +
              testSuites
                .map((s) => `  ${s.name}: ${s.unavailable ? `not run, ${s.unavailable}` : `${s.command.join(" ")} in ${s.image}`}`)
                .join("\n"),
      );
      if (values["plan-only"]) {
        console.log("\nIMPLEMENT_PLANNED --plan-only: nothing was sent to a model.");
        return 0;
      }

      const outcome = await runImplement(
        {
          db,
          config,
          callModel: callClaude,
          index: indexed ? { repo, embed: await createEmbedder(config.embedding) } : undefined,
          tests: testSuites.length > 0 ? { suites: testSuites, baseCache: baseRunCache(db), run: (request) => runInSandbox({ ...request, limits: config.sandbox }) } : undefined,
        },
        spec,
        planned,
      );
      // The proposal folder: everything a person needs to judge it. proposals/ is git-ignored.
      const { folder } = await saveProposal("proposals", repo, planned.baseCommit, proposalFiles(config, spec, planned, outcome));

      console.log(`\n${"=".repeat(72)}\n${describeOutcome(outcome)}\n${"=".repeat(72)}`);
      console.log(`\nHandoff, review and result: ${folder}`);
      if (outcome.patch !== undefined) {
        // Printed, never run: applying the change is Abdulrahman's decision. A fix for a devcrew/* pull request
        // was built in DevCrew's own copy, so it applies to a checkout of that branch, not to the copy.
        const where = values.base.startsWith("devcrew/") ? `in a checkout of ${values.base}:\n  git` : `\n  git -C "${planned.repoRoot}"`;
        console.log(`To apply the change yourself (DevCrew does not run this), ${where} apply "${path.join(folder, "change.patch")}"`);
      }
      console.log(
        `\nIMPLEMENT_DONE status=${outcome.status.replace(" ", "_")} files=${outcome.edits?.files.size ?? 0} ` +
          `refused=${outcome.edits?.refused.length ?? 0} checks_failed=${outcome.contract?.checks.filter((c) => !c.passed).length ?? 0} ` +
          `blockers=${outcome.review?.synthesis.counts.blocker ?? 0} tool_calls=${outcome.implementer.toolCalls.length} ` +
          `tokens_in=${outcome.inputTokens} tokens_out=${outcome.outputTokens} cost=$${outcome.costUsd.toFixed(4)}` +
          `${config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : ""} ` +
          `duration=${(outcome.durationMs / 1000).toFixed(1)}s model=${config.model} auth=${config.auth.mode}`,
      );
      return outcome.status === "failed" ? 1 : 0;
    } finally {
      await db.end();
    }
  }

  if (command === "project-tests") {
    const [name] = rest;
    if (!name) throw new UsageError("project-tests needs the project's name (as in `index --name`).");
    if (values.clear && (values.image || values.command)) throw new UsageError("Use --clear alone, or --image with --command.");
    if (Boolean(values.image) !== Boolean(values.command)) throw new UsageError("Set both --image and --command.");
    const config = loadConfig();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      if (values.clear) await setProjectTests(db, name, null);
      else if (values.image && values.command) {
        await setProjectTests(db, name, { image: values.image.trim(), command: parseTestCommand(values.command) });
      }
      const setup = await getProjectTests(db, name);
      const suites = await getTestSuites(db, name);
      console.log(
        setup
          ? `${name}: tests run in ${setup.image} with ${JSON.stringify(setup.command)} (your setup; it wins over any box)`
          : suites.length > 0
            ? `${name}: ${suites.length} suite${suites.length === 1 ? "" : "s"} found, each run in its own test box:\n${suites.map((s) => `  ${s.name}: ${s.unavailable ?? s.image}`).join("\n")}`
            : `${name}: no test setup and no tests found; proposals are not tested.`,
      );
      // --run: every suite once on the commit the project was scanned at, to check the boxes. No model, $0.
      if (values.run && suites.length > 0) {
        const row = (await db.query("SELECT root, commit_sha FROM repos WHERE name = $1", [name])).rows[0] as { root: string; commit_sha: string | null };
        if (!row.commit_sha) throw new UsageError(`${name} has no scanned commit; refresh it first.`);
        const started = Date.now();
        const commit = row.commit_sha;
        // Each suite is printed as soon as it is done.
        const runs = await runSuitesOnCommit(suites, { repoRoot: row.root, commit }, (request) => runInSandbox({ ...request, limits: config.sandbox }), (r) => {
          const s = r.summary;
          const counts = s?.total !== undefined ? ` passed=${s.total - (s.failing?.length ?? 0)}/${s.total}` : "";
          console.log(`SUITE_RUN repo=${name} commit=${commit.slice(0, 7)} suite="${r.suite}" state=${r.state}${counts}${s ? ` exit=${s.exitCode} duration=${(s.durationMs / 1000).toFixed(1)}s` : ""} cost=$0.00`);
          if (r.why) console.log(`  ${r.why}`);
          else if (r.state !== "passed" && s) console.log(s.outputTail.trim().split("\n").slice(-12).map((l) => `  | ${l}`).join("\n"));
        });
        await logRun(db, { kind: "test-suites", repo: name, durationMs: Date.now() - started, ok: runs.every((r) => r.state === "passed"), detail: { commit: row.commit_sha, runs: runs.map((r) => ({ suite: r.suite, state: r.state, total: r.summary?.total, failing: r.summary?.failing?.length, durationMs: r.summary?.durationMs, why: r.why })) } });
      }
      return 0;
    } finally {
      await db.end();
    }
  }

  if (command === "open-pr") {
    const [folder] = rest;
    if (!folder) throw new UsageError("open-pr needs the proposal folder an implement run wrote.");
    const config = loadConfig();
    const pullRequests = gitHubPullRequests({ apiUrl: config.github.apiUrl, token: config.github.token });
    const plan = await planOpenPr(folder, { github: pullRequests });
    if (values["plan-only"]) {
      console.log(describePrPlan(plan));
      console.log("\nOPEN_PR_PLANNED --plan-only: nothing was pushed.");
      return 0;
    }
    const opened = await openPr(plan, {
      github: pullRequests,
      confirm: async (question) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return (await rl.question(question)).trim() === "yes";
        } finally {
          rl.close();
        }
      },
    });
    if (!opened) {
      console.log("Nothing was pushed (you did not type yes).");
      return 1;
    }
    await recordPullRequest(plan.proposalDir, { url: opened.url, branch: opened.branch, commit: opened.commit });
    console.log(`\nDraft pull request: ${opened.url}`);
    console.log(`OPEN_PR_DONE branch=${opened.branch} commit=${opened.commit.slice(0, 7)} draft=true merged=false`);
    return 0;
  }

  if (command === "index" || command === "search" || command === "ask" || command === "golden") {
    const config = await loadSettings();
    const db = connect(config.databaseUrl);
    try {
      await migrate(db);
      const embed = await createEmbedder(config.embedding);

      if (command === "index") {
        const [root] = rest;
        if (!root) throw new UsageError("index needs the path of a git repository");
        const name = values.name ?? path.basename(path.resolve(root)).toLowerCase();
        const result = await indexRepo(db, embed, config, root, name, { full: values.full });
        console.log(
          `INDEX_OK repo=${result.repo} files=${result.files} chunks=${result.chunks} ` +
            `indexed=${result.filesIndexed} unchanged=${result.filesUnchanged} removed=${result.filesRemoved} ` +
            `embedded=${result.chunksEmbedded} mode=${result.fullReason ? "full" : "incremental"} ` +
            `duration=${(result.durationMs / 1000).toFixed(1)}s cost=$0.00 (local embeddings)`,
        );
        console.log(`TESTS_FOUND repo=${result.repo} suites=${result.tests.suites.length}`);
        for (const suite of result.tests.suites) console.log(`  ${describeSuite(suite)}`);
        for (const note of result.tests.notes) console.log(`  left out: ${note}`);
        // The project's way (W3, W4): the rules reader, unless --no-reading; one that cannot run says why and the
        // index stands.
        if (values["no-reading"]) console.log(`CONVENTIONS repo=${result.repo} reading=skipped (--no-reading) cost=$0.00`);
        else {
          const reading = await readConventions({ db, config, callModel: callClaude, log: (line) => console.log(`  ${line}`) }, name);
          const rules = reading.reading ? reading.reading.rules.length : 0;
          const why = reading.status === "not read" ? ` why=${JSON.stringify(reading.why)}` : "";
          console.log(`CONVENTIONS repo=${result.repo} reading=${reading.status.replace(" ", "-")} rules=${rules} cost=$${reading.costUsd.toFixed(4)}${why}`);
          if (reading.status === "read") {
            for (const r of reading.reading.rules) console.log(`  [${r.topic}] ${r.rule} (${r.examples.map((e) => `${e.path}:${e.line}`).join(", ")})`);
          }
        }
        // Decision D14: a test box per suite, built right away (the only step with the internet on); none where test
        // boxes are off (DEVCREW_TEST_BOXES), so none fails for want of Docker.
        if (result.commit && !config.sandbox.boxes && result.tests.suites.length > 0) console.log("TEST_BOXES off (DEVCREW_TEST_BOXES): none built");
        if (result.commit && config.sandbox.boxes) {
          const boxes = await buildBoxes(
            { db, timeoutS: config.sandbox.buildTimeoutS, log: (line) => console.log(line) },
            { name, root, commit: result.commit, suites: result.tests.suites },
          );
          for (const box of boxes) {
            console.log(`TEST_BOX repo=${name} suite=${box.suite} state=${box.state} built=${box.built} image=${box.image || "none"} duration=${(box.durationMs / 1000).toFixed(1)}s cost=$0.00`);
            if (box.state === "failed") console.log(box.detail?.trim().split("\n").slice(-15).join("\n"));
          }
        }
        return 0;
      }

      if (command === "golden") {
        const file = rest[0] ?? "golden/aama.json";
        const golden = await loadGoldenSet(file);
        const started = new Date();
        const report = await runGoldenSet({ db, embed, config, callModel: callClaude, tracer: createTracer(config.langfuse) }, golden);

        const out = path.join("golden", "results", `${golden.repo}-${started.toISOString().replace(/[:.]/g, "-")}.json`);
        await mkdir(path.dirname(out), { recursive: true });
        await writeFile(out, JSON.stringify({ file, startedAt: started.toISOString(), ...report }, null, 2));

        const estimate = config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : "";
        console.log(
          `GOLDEN_DONE score=${report.passed}/${report.total} (${Math.round((100 * report.passed) / report.total)}%) ` +
            `avg_cost_per_question=$${report.avgCostUsd.toFixed(4)} total_cost=$${report.totalCostUsd.toFixed(4)}${estimate} ` +
            `model_calls=${report.modelCalls} tokens_in=${report.inputTokens} tokens_out=${report.outputTokens} ` +
            `avg_duration=${(report.avgDurationMs / 1000).toFixed(1)}s model=${report.model} details=${out}`,
        );
        return 0;
      }

      const [name, ...words] = rest;
      const query = words.join(" ");
      if (!name || !query) throw new UsageError(`${command} needs a repository name and a question`);

      if (command === "ask") {
        const result = await ask({ db, embed, config, callModel: callClaude, tracer: createTracer(config.langfuse) }, name, query);
        console.log(result.answer);
        if (result.citations.length > 0) {
          console.log("\nSources:");
          for (const c of result.citations) {
            console.log(`  ${c.path}:${c.startLine}${c.endLine > c.startLine ? `-${c.endLine}` : ""}`);
          }
        }
        // One line of accounting for every run, on stderr so stdout is the answer.
        console.error(
          `\n[ask] outcome=${result.outcome} top_similarity=${result.topSimilarity.toFixed(3)} ` +
            `searches=${result.searches.length}${result.searches.length > 0 ? ` (${result.searches.map((s) => JSON.stringify(s)).join(", ")})` : ""} ` +
            `tokens_in=${result.inputTokens} tokens_out=${result.outputTokens} ` +
            `cost=$${result.costUsd.toFixed(4)}${config.auth.mode === "subscription" ? " (estimate, not billed: subscription)" : ""} ` +
            `duration=${(result.durationMs / 1000).toFixed(1)}s model=${config.model} ` +
            `auth=${config.auth.mode}${result.credentialSource && result.credentialSource !== "none" ? `/${result.credentialSource}` : ""}` +
            (result.budget
              ? ` worst_case=$${result.budget.worstCaseUsd.toFixed(4)} searches_allowed=${result.budget.searchesAllowed}/${result.budget.searchesConfigured}`
              : ""),
        );
        if (result.budget && result.budget.searchesAllowed < result.budget.searchesConfigured) {
          console.error(
            `[ask] note: the budget cap guarantees only ${result.budget.searchesAllowed} of the ` +
              `${result.budget.searchesConfigured} configured searches for this question. ` +
              "Raise DEVCREW_MAX_USD_PER_RUN to allow more.",
          );
        }
        if (result.budget && !result.budget.priceKnown) {
          console.error(
            `[ask] note: no list price is known for ${config.model}; the budget plan assumed the dearest model.`,
          );
        }
        return 0;
      }

      const limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive integer");
      for (const hit of await retrieve(db, embed, name, query, limit)) {
        const firstLine = hit.content.trim().split("\n")[0]!.slice(0, 90);
        console.log(`${hit.similarity.toFixed(3)} ${hit.keywordMatch ? "kw" : "  "}  ${hit.path}:${hit.startLine}-${hit.endLine}  ${firstLine}`);
      }
      return 0;
    } finally {
      await db.end();
    }
  }

  throw new UsageError(`Unknown command: ${command}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`${error.message}\n\n${usage}`);
    process.exitCode = 2;
  } else {
    // One line starting with ERROR, so a log monitor can catch any failure.
    const expected =
      error instanceof ConfigError ||
      error instanceof BudgetError ||
      error instanceof ModelError ||
      error instanceof DiffError ||
      error instanceof PostError ||
      error instanceof OpenPrError ||
      error instanceof SandboxError ||
      error instanceof SpecError ||
      error instanceof PrBranchError ||
      error instanceof PrFixError ||
      error instanceof GitHubError;
    const message = expected ? error.message : ((error as Error).stack ?? String(error));
    console.error(`ERROR ${message}`);
    process.exitCode = 1;
  }
}
