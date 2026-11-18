import assert from "node:assert/strict";
import { test } from "node:test";
import { type SandboxRequest, type SandboxResult, SandboxError } from "./sandbox.ts";
import { judge, parseTestReport, runProjectTests, type TestRunSummary } from "./test-run.ts";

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
