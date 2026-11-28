import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { type Lesson, LessonError, newLesson } from "./lesson.ts";
import { lessonProposalFiles } from "./lesson-proposal.ts";
import type { LessonRecord } from "./lesson-run.ts";
import { OpenPrError, planOpenPr } from "./open-pr.ts";
import { acceptOutsideFiles, readProposal, saveProposal } from "./proposals.ts";

// A finished lesson on a project, as a proposal on the Implement page (asked for by Abdulrahman, 2026-11-28).

const dir = mkdtempSync(path.join(tmpdir(), "devcrew-lesson-proposal-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const AT = "2026-11-27T15:51:44.262Z";
const BASE = "d505ee1d73d52770e61ae4716f3c90d2843a568e";
const SPEC = {
  ticket: "فعالية يومها خلص لسه تقبل تسجيلات.",
  title: "Close registration once an event's day is over",
  goal: "Once an event's day is over, the register endpoint turns new registrations away.",
  files: ["server/Api/RegistrationsEndpoints.cs", "server/Tests/RegistrationWaitlistTests.cs", "server/Tests/PastEventTests.cs"],
  checks: [{ id: "test-past", file: "server/Tests/RegistrationWaitlistTests.cs", pattern: "Past", must: "match" as const, why: "a test for a past event" }],
  forYou: ["Open yesterday's event: the form is gone."],
  decisions: [],
};
const PATCH = [
  "diff --git a/server/Api/RegistrationsEndpoints.cs b/server/Api/RegistrationsEndpoints.cs",
  "--- a/server/Api/RegistrationsEndpoints.cs",
  "+++ b/server/Api/RegistrationsEndpoints.cs",
  "@@ -1 +1 @@",
  "-open",
  "+closed when past",
  "diff --git a/server/Tests/PastEventTests.cs b/server/Tests/PastEventTests.cs",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/server/Tests/PastEventTests.cs",
  "@@ -0,0 +1 @@",
  "+Rejects_Past_Event",
  "diff --git a/server/Tests/EmailOutboxTests.cs b/server/Tests/EmailOutboxTests.cs",
  "--- a/server/Tests/EmailOutboxTests.cs",
  "+++ b/server/Tests/EmailOutboxTests.cs",
  "@@ -1 +1 @@",
  "-old date",
  "+future date",
  "",
].join("\n");
const FILES = {
  "server/Api/RegistrationsEndpoints.cs": "closed when past\n",
  "server/Tests/PastEventTests.cs": "Rejects_Past_Event\n",
  "server/Tests/EmailOutboxTests.cs": "future date\n",
};

/** A lesson on a project as the lesson runner leaves it: approved, with its change, as yemenbreeze's was on 2026-11-27. */
function doneRecord(root: string, change: LessonRecord["change"] = { patch: PATCH, files: FILES }, lesson: Partial<Lesson> = {}): LessonRecord {
  return {
    lesson: {
      ...newLesson("45e09c76d5ba", "Salem", "beginner", "project:yemenbreeze", AT),
      state: "done",
      approvedAt: AT,
      steps: [{ text: "Running the project's own tests on the change." }, { text: "The project's tests: passed." }],
      run: {
        status: "ready",
        points: [
          { severity: "should-fix", file: "server/Tests/EmailOutboxTests.cs", line: 238, title: "Past-event cancel test likely crashes before it checks anything" },
          { severity: "nit", file: "server/Api/RegistrationsEndpoints.cs", line: 3, title: "A clearer name" },
        ],
      },
      ...lesson,
    } as Lesson,
    spentUsd: 1.48,
    project: { source: { project: "yemenbreeze", branch: "main", ticket: SPEC.ticket, root, baseCommit: BASE }, draft: '{"draft": "read me"}', spec: SPEC },
    root,
    baseCommit: BASE,
    ...(change ? { change } : {}),
  };
}

const refusedWith = (fn: () => unknown, message: RegExp) => assert.throws(fn, (e: Error) => e instanceof LessonError && message.test(e.message));

test("only a finished lesson on a project, with a change, not sent before, becomes a proposal", () => {
  const done = doneRecord("/projects/yemenbreeze");
  refusedWith(() => lessonProposalFiles({ ...done, project: undefined }), /Only a lesson on your own project/);
  for (const state of ["checking", "your-turn", "not-ready", "stopped"] as const) {
    refusedWith(() => lessonProposalFiles({ ...done, lesson: { ...done.lesson, state } }), /approve the change first/);
  }
  refusedWith(() => lessonProposalFiles({ ...done, change: undefined }), /no change to send/);
  refusedWith(() => lessonProposalFiles({ ...done, sentAs: "yemenbreeze-d505ee1-2026-11-28T10-00-00-000Z" }), /already a proposal on the Implement page: yemenbreeze-d505ee1-2026-11-28T10-00-00-000Z/);
});

test("a lesson that kept its run's proposal gives that proposal, on the lesson's branch, saying which lesson", () => {
  const kept = {
    "spec.json": `${JSON.stringify(SPEC, null, 2)}\n`,
    "handoff.md": "# Handoff from the implementer\n\nI closed registration for past events.\n",
    "result.json": `${JSON.stringify({ status: "ready", headline: "Ready: all checks pass.", repoRoot: "/projects/yemenbreeze", base: BASE, baseCommit: BASE, edits: { files: Object.keys(FILES), outside: [{ file: "server/Tests/EmailOutboxTests.cs", why: "Its event date was in the past." }] }, contract: { passed: true, checks: [] } }, null, 2)}\n`,
    "change.patch": PATCH,
    "review.md": "# Review: 1 should-fix\n\nThe whole review.\n",
  };
  const files = lessonProposalFiles(doneRecord("/projects/yemenbreeze", { patch: PATCH, files: FILES, proposal: kept }));
  assert.deepEqual(Object.keys(files).sort(), Object.keys(kept).sort());
  for (const name of ["spec.json", "handoff.md", "change.patch", "review.md"]) assert.equal(files[name], kept[name as keyof typeof kept], name);
  const result = JSON.parse(files["result.json"]!);
  assert.equal(result.base, "main", "a pull request goes into the lesson's branch, not its commit");
  assert.equal(result.baseCommit, BASE);
  assert.equal(result.headline, "Ready: all checks pass.");
  assert.deepEqual(result.edits.outside, [{ file: "server/Tests/EmailOutboxTests.cs", why: "Its event date was in the past." }], "the implementer's own reason, kept");
  assert.deepEqual(result.fromLesson, { id: "45e09c76d5ba", learner: "Salem", approvedAt: AT });
});

test("a lesson from before lessons kept their proposal gives one made from what it kept, saying so", () => {
  const files = lessonProposalFiles(doneRecord("/projects/yemenbreeze"));
  assert.deepEqual(Object.keys(files).sort(), ["change.patch", "handoff.md", "result.json", "review.md", "spec.json"]);
  assert.equal(files["change.patch"], PATCH);
  assert.deepEqual(JSON.parse(files["spec.json"]!), SPEC, "the plan as the learner OK'd it, without its draft line");
  const result = JSON.parse(files["result.json"]!);
  assert.equal(result.status, "ready");
  assert.match(result.headline, /^Ready: made and approved in a lesson\b.*1 file is outside the spec and needs your OK before a pull request\.$/);
  assert.ok(!result.headline.includes("Salem"), "the learner's name stays out of what a pull request shows");
  assert.deepEqual([result.repoRoot, result.base, result.baseCommit], ["/projects/yemenbreeze", "main", BASE]);
  assert.deepEqual(result.edits.files, Object.keys(FILES));
  assert.deepEqual(result.edits.created, ["server/Tests/PastEventTests.cs"]);
  assert.deepEqual(result.edits.outside.map((o: { file: string }) => o.file), ["server/Tests/EmailOutboxTests.cs"], "the one file the plan did not name");
  assert.match(result.edits.outside[0].why, /did not keep the implementer's reason/);
  assert.deepEqual(result.review.counts, { blocker: 0, "should-fix": 1, nit: 1 });
  assert.deepEqual(result.review.issues.map((i: { severity: string; line: number }) => [i.severity, i.line]), [["should-fix", 238], ["nit", 3]], "the points, as findings the page lists");
  assert.equal(result.review.issues[0].confidence, undefined, "no confidence is made up");
  assert.deepEqual(result.contract.checks.map((c: { id: string; passed: boolean }) => [c.id, c.passed]), [["test-past", true]], "a ready run passed every check of its spec");
  assert.deepEqual([result.tests.verdict, result.tests.ok], ["passed", true], "from the lesson's own step");
  assert.equal(result.durationMs, 0, "the lesson's own time, start to approval");
  assert.equal(result.costUsd, 1.48);
  assert.equal(result.fromLesson.id, "45e09c76d5ba");
  assert.match(files["handoff.md"]!, /^# Handoff from the implementer\n/);
  assert.match(files["handoff.md"]!, /did not keep the implementer's own note/);
  assert.match(files["handoff.md"]!, /^- `server\/Tests\/EmailOutboxTests\.cs`: /m);
  assert.match(files["review.md"]!, /^# Review: /);
  assert.match(files["review.md"]!, /^- \*\*should-fix\*\* `server\/Tests\/EmailOutboxTests\.cs:238`: Past-event cancel test likely crashes before it checks anything$/m);
  assert.match(files["review.md"]!, /^- \*\*nit\*\* `server\/Api\/RegistrationsEndpoints\.cs:3`: A clearer name$/m);

  // No tests line in the steps, no points: said plainly, never made up.
  const bare = lessonProposalFiles(doneRecord("/projects/yemenbreeze", { patch: PATCH, files: { "server/Api/RegistrationsEndpoints.cs": "x\n" } }, { steps: [], run: { status: "ready", points: [] } }));
  const bareResult = JSON.parse(bare["result.json"]!);
  assert.equal(bareResult.tests, undefined);
  assert.deepEqual(bareResult.edits.outside, []);
  assert.doesNotMatch(bareResult.headline, /outside the spec/);
  assert.match(bare["review.md"]!, /raised no points/);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
}

test("saved, a lesson's proposal reads as a ready proposal, and open-pr holds it until its outside file is accepted", async () => {
  // A project with no origin: open-pr's checks of the proposal itself come first, before anything about GitHub.
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-lesson-proposal-repo-"));
  after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "# yemenbreeze\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const proposals = path.join(dir, "proposals");
  const { id, folder } = await saveProposal(proposals, "yemenbreeze", BASE, lessonProposalFiles(doneRecord(repo)));

  const view = await readProposal(proposals, id);
  assert.equal(view.status, "ready");
  assert.equal(view.title, SPEC.title);
  assert.equal(view.base, "main");
  assert.deepEqual(view.outside.map((o) => o.file), ["server/Tests/EmailOutboxTests.cs"]);
  assert.equal(view.outsideAccepted, null);
  assert.equal(view.tests?.verdict, "passed");
  assert.equal(view.pullRequest, null);
  assert.deepEqual(view.fromLesson, { id: "45e09c76d5ba", keptOnly: true }, "its page links back to the lesson, and knows only titles were kept");

  const github = { check: async () => assert.fail("GitHub is not asked before the proposal's own checks pass") } as never;
  await assert.rejects(planOpenPr(folder, { github }), (e: Error) => e instanceof OpenPrError && /outside its spec \(server\/Tests\/EmailOutboxTests\.cs\)/.test(e.message));
  await acceptOutsideFiles(proposals, id);
  // Accepted: open-pr goes on to the repository, which here has no GitHub origin, so it stops there.
  await assert.rejects(planOpenPr(folder, { github }), (e: Error) => e instanceof OpenPrError && /has no "origin" remote/.test(e.message));
  assert.equal(git(repo, "status", "--porcelain"), "", "the project itself was never touched");
});
