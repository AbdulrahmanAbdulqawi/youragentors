import assert from "node:assert/strict";
import { test } from "node:test";
import { type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";
import { type BaseRunCache, changedFiles, combineSuites, judge, parseTestReport, runProjectTests, runSuitesOnCommit, runTestSuites, suiteAffected, type SuiteOutcome, type TestRunSummary } from "./test-run.ts";
import type { LiveTests } from "./test-progress.ts";

const junit = (failing: string[], passing: string[] = ["ok"]) =>
  `<testsuites>${passing.map((n) => `<testcase classname="t" name="${n}"/>`).join("")}${failing
    .map((n) => `<testcase classname="t" name="${n}"><failure message="x">boom</failure></testcase>`)
    .join("")}</testsuites>`;

test("JUnit and TRX reports give the tests and the failing ones", () => {
  assert.deepEqual(parseTestReport(junit(["b &amp; c"], ["a"])), { total: 2, failing: ["t.b & c"] });
  const trx = `<TestRun><Results>
    <UnitTestResult testId="1" testName="Contact_rejects_bad_email" outcome="Passed" />
    <UnitTestResult testId="2" testName="Slug_conflict" outcome="Failed"><Output/></UnitTestResult>
  </Results></TestRun>`;
  assert.deepEqual(parseTestReport(trx), { total: 2, failing: ["Slug_conflict"] });
  assert.equal(parseTestReport("not xml"), undefined);
});

const run = (over: Partial<TestRunSummary> = {}): TestRunSummary => ({ exitCode: 0, timedOut: false, durationMs: 1000, outputTail: "", ...over });

test("only passing, or failures that were already there, let a proposal be ready", () => {
  const verdict = (base: TestRunSummary, proposal: TestRunSummary, rerun?: boolean) => {
    const j = judge(base, proposal, rerun);
    return [j.verdict, j.ok];
  };
  assert.deepEqual(verdict(run(), run({ total: 8, failing: [] })), ["passed", true]);
  assert.deepEqual(verdict(run(), run({ timedOut: true, exitCode: null })), ["timed out", false]);
  assert.deepEqual(verdict(run(), run({ exitCode: 1 }), true), ["flaky", false]);
  assert.deepEqual(verdict(run(), run({ exitCode: 1, failing: ["t.new"], total: 5 }), false), ["failed", false]);
  assert.deepEqual(verdict(run({ exitCode: 1, failing: ["t.old"] }), run({ exitCode: 1, failing: ["t.old"] }), false), ["already failing", true]);
  const added = judge(run({ exitCode: 1, failing: ["t.old"] }), run({ exitCode: 1, failing: ["t.new", "t.old"] }), false);
  assert.deepEqual([added.verdict, added.ok, added.newFailures], ["new failures", false, ["t.new"]]);
  assert.deepEqual(verdict(run({ exitCode: 1 }), run({ exitCode: 1 }), false), ["cannot judge", false], "no report: old and new cannot be told apart");
});

test("when most tests already fail without the change, the tests are not really running: nothing is blamed on the change", () => {
  // zzpDesk, 2026-11-22: its API tests start their own Postgres in Docker (Testcontainers), which the sealed box does
  // not have. 55 of 56 failed on both sides, but under different names, and 29 were reported as new failures.
  const names = (from: number, n: number) => Array.from({ length: n }, (_, i) => `ZzpDesk.Api.Tests.T${from + i}`);
  const broken = judge(run({ exitCode: 1, total: 56, failing: names(0, 55) }), run({ exitCode: 1, total: 55, failing: names(29, 55) }), false);
  assert.deepEqual([broken.verdict, broken.ok, broken.newFailures], ["cannot judge", false, []]);
  assert.match(broken.summary, /55 of 56 tests already fail without the change/);
  // A few old failures are still told apart from new ones.
  const few = judge(run({ exitCode: 1, total: 10, failing: names(0, 2) }), run({ exitCode: 1, total: 10, failing: names(0, 3) }), false);
  assert.deepEqual([few.verdict, few.newFailures], ["new failures", ["ZzpDesk.Api.Tests.T2"]]);
});

const result = (over: Partial<SandboxResult> = {}): SandboxResult => ({
  exitCode: 0, passed: true, timedOut: false, outputTooLarge: false, killed: false, outputTail: "", outputBytes: 0, durationMs: 500, reports: {}, ...over,
});

test("the base and the proposal each run once, and a failing proposal once more", async () => {
  const setup = { image: "devcrew-test/shop", command: ["node", "--test"] };
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const fake = (onProposal: (n: number) => SandboxResult) => {
    const requests: SandboxRequest[] = [];
    let proposals = 0;
    return {
      requests,
      run: async (request: SandboxRequest) => {
        requests.push(request);
        return request.patch ? onProposal(++proposals) : result({ reports: { "r.xml": junit([]) } });
      },
    };
  };

  const green = fake(() => result({ reports: { "r.xml": junit([], ["a", "b"]) } }));
  const passed = await runProjectTests(setup, where, green.run);
  assert.deepEqual([passed.verdict, passed.ok, passed.proposal?.total], ["passed", true, 2]);
  assert.deepEqual(green.requests.map((r) => [r.commit, r.patch ?? null, r.image, r.command.join(" ")]), [
    ["abc", null, "devcrew-test/shop", "node --test"],
    ["abc", "diff", "devcrew-test/shop", "node --test"],
  ]);

  const red = fake(() => result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["new"]) } }));
  const failed = await runProjectTests(setup, where, red.run);
  assert.deepEqual([failed.verdict, failed.newFailures], ["failed", ["t.new"]]);
  assert.equal(red.requests.length, 3, "a failing proposal is run once more");

  const flaky = await runProjectTests(setup, where, fake((n) => (n === 1 ? result({ exitCode: 1, passed: false }) : result())).run);
  assert.equal(flaky.verdict, "flaky");

  const slow = fake(() => result({ exitCode: null, passed: false, timedOut: true }));
  assert.equal((await runProjectTests(setup, where, slow.run)).verdict, "timed out");
  assert.equal(slow.requests.length, 2, "a timeout is not run again");

  const missing = await runProjectTests(setup, where, async () => {
    throw new SandboxError("Docker is not available");
  });
  assert.deepEqual([missing.verdict, missing.ok], ["could not run", false]);
  assert.match(missing.summary, /could not be run: Docker is not available/);
});

test("several suites (v5, E3): each runs on the base and the proposal in turn; ready only when every one is", async () => {
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const suites = [
    { name: ".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", image: "devcrew-test/shop-dotnet-shop.tests:1", command: ["/devcrew/run-tests"] },
    { name: "Node (karma) in shop.client", image: "devcrew-test/shop-node-shop.client:1", command: ["/devcrew/run-tests"] },
    { name: "Flutter 3.24.0 (flutter) in mobile", image: "", command: ["/devcrew/run-tests"], unavailable: "its test box failed to build (see the Projects page)" },
  ];
  const requests: SandboxRequest[] = [];
  const seen: string[] = [];
  // .NET: the integration tests fail on both (no database); Node: one test breaks only with the proposal.
  const fakeRun = async (request: SandboxRequest) => {
    requests.push(request);
    if (request.image.includes("dotnet")) return result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["db"], ["a"]) } });
    return request.patch ? result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["cart"]) } }) : result({ reports: { "r.xml": junit([]) } });
  };
  const outcome = await runTestSuites(suites, where, fakeRun, (name, o) => seen.push(`${name}: ${o.verdict}`));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.verdict, "failed", "what the implementer can fix ranks first");
  assert.deepEqual(outcome.newFailures, ["Node (karma) in shop.client: t.cart"]);
  assert.deepEqual(seen, [
    ".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj: already failing",
    "Node (karma) in shop.client: failed",
    "Flutter 3.24.0 (flutter) in mobile: could not run",
  ]);
  assert.deepEqual(outcome.suites!.map((x) => [x.suite, x.verdict, x.ok]), [
    [".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", "already failing", true],
    ["Node (karma) in shop.client", "failed", false],
    ["Flutter 3.24.0 (flutter) in mobile", "could not run", false],
  ]);
  assert.ok(
    outcome.summary.startsWith("2 of 3 test suites are not passing: Node (karma) in shop.client: The project's tests fail with the proposal and passed on the base"),
    outcome.summary,
  );
  assert.match(outcome.suites![2]!.summary, /Not run in the test box: its test box failed to build/);
  // The suite whose box is not ready is never sent to the sandbox; the others run one after another.
  assert.deepEqual([...new Set(requests.map((r) => r.image))], ["devcrew-test/shop-dotnet-shop.tests:1", "devcrew-test/shop-node-shop.client:1"]);
  const firstNode = requests.findIndex((r) => r.image.includes("node"));
  assert.ok(requests.slice(firstNode).every((r) => r.image.includes("node")), "a suite starts only when the one before has finished");
});

test("combining: one suite reads as before; every suite fine is ready; the worst verdict leads", () => {
  const o = (suite: string, verdict: SuiteOutcome["verdict"], ok: boolean, newFailures: string[] = []): SuiteOutcome => ({
    suite, verdict, ok, summary: `${suite} ${verdict}.`, image: `i-${suite}`, command: ["/devcrew/run-tests"], newFailures,
  });
  const one = combineSuites([o("a", "failed", false, ["x"])]);
  assert.deepEqual([one.verdict, one.summary, one.newFailures, one.suites?.length], ["failed", "a failed.", ["x"], 1]);
  const fine = combineSuites([o("a", "passed", true), o("b", "already failing", true)]);
  assert.deepEqual([fine.ok, fine.verdict], [true, "already failing"]);
  assert.match(fine.summary, /pass with the proposal in all 2 suites/);
  const mixed = combineSuites([o("a", "could not run", false), o("b", "timed out", false), o("c", "passed", true)]);
  assert.deepEqual([mixed.ok, mixed.verdict, mixed.image], [false, "timed out", "i-b"]);
  assert.throws(() => combineSuites([]), /at least one suite/);
});

test("every suite run once on a commit, for checking the boxes ($0, no model)", async () => {
  const suites = [
    { name: "a", image: "devcrew-test/a:1", command: ["/devcrew/run-tests"] },
    { name: "b", image: "devcrew-test/b:1", command: ["/devcrew/run-tests"] },
    { name: "c", image: "devcrew-test/c:1", command: ["/devcrew/run-tests"] },
    { name: "d", image: "", command: ["/devcrew/run-tests"], unavailable: "its test box is still being built" },
  ];
  const told: string[] = [];
  const runs = await runSuitesOnCommit(
    suites,
    { repoRoot: "/code/shop", commit: "abc" },
    async (request) => {
      assert.equal(request.patch, undefined);
      if (request.image.startsWith("devcrew-test/a")) return result({ reports: { "r.xml": junit([], ["x", "y"]) } });
      if (request.image.startsWith("devcrew-test/b")) return result({ exitCode: null, passed: false, timedOut: true });
      throw new SandboxError("The image devcrew-test/c:1 is not on this computer.");
    },
    (done) => told.push(`${done.suite} ${done.state}`),
  );
  assert.deepEqual(told, ["a passed", "b timed out", "c could not run", "d could not run"], "each suite is told as soon as it is done");
  assert.deepEqual(runs.map((r) => [r.suite, r.state, r.summary?.total ?? null, r.why ?? null]), [
    ["a", "passed", 2, null],
    ["b", "timed out", null, null],
    ["c", "could not run", null, "The image devcrew-test/c:1 is not on this computer."],
    ["d", "could not run", null, "its test box is still being built"],
  ]);
});

test("Dart's JSON reporter (flutter test --file-reporter): each test by file and name; a file that cannot load counts once", () => {
  const events = [
    { protocolVersion: "0.1.1", runnerVersion: null, type: "start" },
    { suite: { id: 0, platform: "vm", path: "/work/mobile/test/a_test.dart" }, type: "suite" },
    { test: { id: 1, name: "loading /work/mobile/test/a_test.dart", suiteID: 0 }, type: "testStart" },
    { testID: 1, result: "success", skipped: false, hidden: true, type: "testDone" },
    { test: { id: 2, name: "cart adds an item", suiteID: 0 }, type: "testStart" },
    { testID: 2, result: "success", skipped: false, hidden: false, type: "testDone" },
    { test: { id: 3, name: "cart totals", suiteID: 0 }, type: "testStart" },
    { testID: 3, result: "failure", skipped: false, hidden: false, type: "testDone" },
    { test: { id: 4, name: "icons write", suiteID: 0 }, type: "testStart" },
    { testID: 4, result: "success", skipped: true, hidden: false, type: "testDone" },
    { suite: { id: 1, platform: "vm", path: "/work/mobile/test/broken_test.dart" }, type: "suite" },
    { test: { id: 5, name: "loading /work/mobile/test/broken_test.dart", suiteID: 1 }, type: "testStart" },
    { testID: 5, result: "error", skipped: false, hidden: true, type: "testDone" },
    { success: false, type: "done" },
  ];
  const text = `${events.map((e) => JSON.stringify(e)).join("\n")}\nnot json at all\n`;
  assert.deepEqual(parseTestReport(text), {
    total: 3,
    failing: ["mobile/test/a_test.dart: cart totals", "mobile/test/broken_test.dart: loading /work/mobile/test/broken_test.dart"],
  });
  assert.equal(parseTestReport('{"type":"start"}\n{"type":"done"}'), undefined, "not a test report");
});

test("tests that can never run in a box are for a person to run: the change can be ready, and they are always named", async () => {
  // Decided by Abdulrahman, 2026-11-22: zzpDesk's API tests start their own database (Testcontainers), so they never
  // run in a box; the rest passing makes the change ready, with those tests named for him to run before merging.
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const passing = async (): Promise<SandboxResult> => ({
    exitCode: 0, passed: true, timedOut: false, outputTooLarge: false, killed: false, outputTail: "", outputBytes: 0, durationMs: 5, reports: {},
  });
  const api = { name: ".NET 10.0 (xunit) in Api.Tests", image: "", command: ["/devcrew/run-tests"], unavailable: "its tests start their own containers", runYourself: true };
  const backend = { name: ".NET 10.0 (xunit) in Shop.slnx", image: "devcrew-test/shop-dotnet-root:1", command: ["/devcrew/run-tests"] };
  const mixed = await runTestSuites([api, backend], where, passing);
  assert.deepEqual([mixed.verdict, mixed.ok], ["run yourself", true]);
  assert.match(mixed.summary, /pass with the proposal in 1 of 2 suites\. Run these yourself, DevCrew cannot: \.NET 10\.0 \(xunit\) in Api\.Tests\./);

  const only = await runTestSuites([api, { ...api, name: "Other.Tests" }], where, passing);
  assert.deepEqual([only.verdict, only.ok], ["run yourself", true]);
  assert.match(only.summary, /^None of the project's tests can run in the test box\. Run them yourself before merging/);

  // A box that is not ready is DevCrew's to fix, not the person's: it still keeps the change from being ready.
  const broken = await runTestSuites([backend, { ...backend, name: "Web", unavailable: "its test box failed to build" }], where, passing);
  assert.deepEqual([broken.verdict, broken.ok], ["could not run", false]);
});

test("the test step is told as it goes: each suite waits, runs and ends, with counts and failing tests (for the screen)", async () => {
  // Asked for by Abdulrahman, 2026-11-22: which tests pass and fail while a change is tested, and why they fail.
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const suites = [
    { name: "Node (karma) in shop.client", image: "devcrew-test/shop-node-shop.client:1", command: ["/devcrew/run-tests"] },
    { name: "Flutter in mobile", image: "", command: ["/devcrew/run-tests"], unavailable: "its test box failed to build" },
  ];
  const snapshots: LiveTests[] = [];
  const fakeRun = async (request: SandboxRequest) => {
    request.onStart?.();
    request.onOutput?.("Chrome Headless 156.0.0.0 (Linux 0.0.0): Executed 1 of 2 SUCCESS (0 secs)\n");
    return request.patch
      ? result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["cart"], ["a"]) } })
      : result({ reports: { "r.xml": junit([], ["a", "cart"]) } });
  };
  const outcome = await runTestSuites(suites, where, fakeRun, undefined, (live) => snapshots.push(structuredClone(live)));
  assert.deepEqual(snapshots[0], {
    suites: [
      { suite: "Node (karma) in shop.client", state: "waiting", runs: [] },
      { suite: "Flutter in mobile", state: "not run", runs: [] },
    ],
  });
  assert.ok(snapshots.some((s) => s.suites[0]!.state === "running" && s.suites[0]!.runs.some((r) => r.state === "running" && r.counts.total === 2)), "counts while it runs");
  const last = snapshots.at(-1)!;
  const [node, flutter] = last.suites;
  assert.equal(node!.state, "done");
  assert.equal(node!.verdict, "failed");
  assert.deepEqual(node!.newFailures, ["t.cart"]);
  assert.deepEqual(node!.runs.map((r) => [r.which, r.state, r.result]), [
    ["old code", "done", "passed"],
    ["changed code", "done", "failed"],
    ["changed code, again", "done", "failed"],
  ]);
  const changed = node!.runs[1]!;
  assert.deepEqual(changed.counts, { passed: 1, failed: 1, skipped: 0, total: 2 }, "from the report once done");
  assert.deepEqual(changed.failures, [{ name: "t.cart", message: "x" }]);
  assert.equal(flutter!.verdict, "could not run");
  // The proposal keeps the same counts and failures for its page.
  assert.deepEqual(outcome.suites![0]!.proposal?.failures, [{ name: "t.cart", message: "x" }]);
  assert.deepEqual(outcome.suites![0]!.proposal?.counts, { passed: 1, failed: 1, skipped: 0, total: 2 });
});

// ---- faster tests (asked for by Abdulrahman, 2026-11-22) ----------------------------------------------------------

test("a patch's changed files are read from its headers, both names of a rename", () => {
  const patch = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n" +
    "diff --git a/old/name.ts b/new/name.ts\nsimilarity index 90%\n";
  assert.deepEqual(changedFiles(patch), ["src/a.ts", "old/name.ts", "new/name.ts"]);
  assert.deepEqual(changedFiles("not a patch"), []);
});

// ReelHub's three suites: a .NET solution that builds its siblings, and two separate apps in folders of their own.
const dotnet = { scope: { folder: "ReelHub.Tests", own: false } };
const karma = { scope: { folder: "reelhub.client", own: true } };
const flutter = { scope: { folder: "mobile", own: true } };
const reelhub = [dotnet, karma, flutter];
const affected = (files: string[]) => reelhub.map((s) => suiteAffected(s, reelhub, files));

test("only the suites a change can touch are run; when in doubt, a suite runs", () => {
  // Spec 2 (2026-11-22): the Angular app's files only. .NET and Flutter cannot be affected.
  assert.deepEqual(affected(["reelhub.client/src/app/features/settings/settings.component.ts", "reelhub.client/public/i18n/en.json"]), [false, true, false]);
  // The backend: .NET only; the separate apps do not build it.
  assert.deepEqual(affected(["ReelHub.Business/Services/MetaOutboxDispatcher.cs", "ReelHub.Tests/Services/X.cs"]), [true, false, false]);
  assert.deepEqual(affected(["mobile/lib/main.dart"]), [false, false, true]);
  // A file at the project's top (a shared config) can affect every suite.
  assert.deepEqual(affected(["Directory.Build.props"]), [true, true, true]);
  // A folder that only starts like an app's is not inside it.
  assert.deepEqual(affected(["reelhub.client-old/x.ts"]), [true, false, false]);
  // No scope (a setup a person typed), or no files read from the patch: always run.
  assert.equal(suiteAffected({}, reelhub, ["reelhub.client/a.ts"]), true);
  assert.deepEqual(affected([]), [true, true, true]);
});

test("a suite the change cannot affect is not run, and is named as such; the change can be ready", async () => {
  const where = { repoRoot: "/code/reelhub", baseCommit: "abc", patch: "diff --git a/reelhub.client/a.ts b/reelhub.client/a.ts\n" };
  const suites = [
    { name: ".NET", image: "devcrew-test/dotnet:1", command: ["/devcrew/run-tests"], ...dotnet },
    { name: "Karma", image: "devcrew-test/karma:1", command: ["/devcrew/run-tests"], ...karma },
    // Its box failed to build, but the change cannot affect it either: not affected, not "could not run".
    { name: "Flutter", image: "", command: ["/devcrew/run-tests"], unavailable: "its test box failed to build", ...flutter },
  ];
  const images: string[] = [];
  let live: LiveTests | undefined;
  const outcome = await runTestSuites(suites, where, async (request) => (images.push(request.image), result()), undefined, (l) => (live = l));
  assert.deepEqual([...new Set(images)], ["devcrew-test/karma:1"], "only Karma ran");
  assert.deepEqual(outcome.suites!.map((s) => [s.suite, s.verdict, s.ok]), [[".NET", "not affected", true], ["Karma", "passed", true], ["Flutter", "not affected", true]]);
  assert.equal(outcome.ok, true);
  assert.match(outcome.summary, /pass with the proposal in the suite it can affect.*Not run, as the change cannot affect them: \.NET, Flutter\./);
  assert.deepEqual(live!.suites.map((s) => [s.suite, s.state, s.verdict]), [[".NET", "not run", "not affected"], ["Karma", "done", "passed"], ["Flutter", "not run", "not affected"]]);
});

test("the old code is run once per commit and box: its result is kept and used again", async () => {
  const kept = new Map<string, TestRunSummary>();
  const cache: BaseRunCache = { get: async (k) => kept.get(k), set: async (k, s) => void kept.set(k, s) };
  const setup = { image: "devcrew-test/shop:1", command: ["/devcrew/run-tests"], script: "#!/bin/sh\nnpm test" };
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const requests: SandboxRequest[] = [];
  const fakeRun = async (request: SandboxRequest) => (requests.push(request), result({ reports: { "r.xml": junit([], ["a", "b"]) } }));
  const first = await runProjectTests(setup, where, fakeRun, undefined, cache);
  assert.equal(requests.length, 2, "old and changed code the first time");
  const live: LiveTests = { suites: [{ suite: "shop", state: "waiting", runs: [] }] };
  const again = await runProjectTests(setup, where, fakeRun, { suite: live.suites[0]!, changed: () => {} }, cache);
  assert.equal(requests.length, 3, "only the changed code the second time");
  assert.equal(requests[2]!.patch, "diff");
  assert.deepEqual(again.base, first.base, "the same old-code result");
  assert.deepEqual(live.suites[0]!.runs.map((r) => [r.which, r.reused ?? false, r.result]), [["old code", true, "passed"], ["changed code", false, "passed"]]);
  // Another commit, or the same commit in a rebuilt box (another image), is run again.
  await runProjectTests(setup, { ...where, baseCommit: "def" }, fakeRun, undefined, cache);
  await runProjectTests({ ...setup, image: "devcrew-test/shop:2" }, where, fakeRun, undefined, cache);
  assert.equal(requests.length, 7);
  // A timed-out old-code run says nothing about the code: never kept.
  const slowKept = new Map<string, TestRunSummary>();
  const slowCache: BaseRunCache = { get: async (k) => slowKept.get(k), set: async (k, s) => void slowKept.set(k, s) };
  await runProjectTests(setup, where, async (r) => (r.patch ? result() : result({ exitCode: null, passed: false, timedOut: true })), undefined, slowCache);
  assert.equal(slowKept.size, 0);
});

test("the change is run once more only when that could change the verdict", async () => {
  const setup = { image: "devcrew-test/shop:1", command: ["/devcrew/run-tests"] };
  const where = { repoRoot: "/code/shop", baseCommit: "abc", patch: "diff" };
  const count = async (onProposal: () => SandboxResult, onBase: () => SandboxResult = () => result({ reports: { "r.xml": junit([]) } })) => {
    let n = 0;
    const outcome = await runProjectTests(setup, where, async (r) => (n++, r.patch ? onProposal() : onBase()));
    return [outcome.verdict, n];
  };
  // The code does not build (ReelHub's spec 2, a TypeScript error): it fails the same way every time.
  const tsError = "Error: src/app/x.ts:12:5 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.";
  assert.deepEqual(await count(() => result({ exitCode: 1, passed: false, outputTail: tsError })), ["failed", 2]);
  // It fails only where the old code failed: already fine, nothing to learn from a second run.
  const old = () => result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["db"]) } });
  assert.deepEqual(await count(old, old), ["already failing", 2]);
  // A real new failure is still run again, to tell a flaky test from a broken one.
  assert.deepEqual(await count(() => result({ exitCode: 1, passed: false, reports: { "r.xml": junit(["cart"]) } })), ["failed", 3]);
});
