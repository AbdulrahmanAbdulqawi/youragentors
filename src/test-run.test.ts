import assert from "node:assert/strict";
import { test } from "node:test";
import { type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";
import { combineSuites, judge, parseTestReport, runProjectTests, runSuitesOnCommit, runTestSuites, type SuiteOutcome, type TestRunSummary } from "./test-run.ts";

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
  assert.match(outcome.suites![2]!.summary, /could not be run: its test box failed to build/);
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
