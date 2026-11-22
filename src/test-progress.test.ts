// What a test run is doing and what failed, read from test tools' output and reports (src/test-progress.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildErrors, countsFromOutput, failuresFromOutput, followOutput, lastLine, type LiveRun, MAX_FAILURES, reportDetails } from "./test-progress.ts";

test("counts are read from each test tool's own output, the latest line winning", () => {
  // Karma redraws its progress line with terminal codes.
  const karma = "\x1b[1A\x1b[2KChrome Headless 156 (Linux 0.0.0): Executed 399 of 691 SUCCESS (0 secs)\n\x1b[1A\x1b[2KChrome Headless 156 (Linux 0.0.0): Executed 400 of 691 (2 FAILED) (skipped 3) (0 secs)\n";
  assert.deepEqual(countsFromOutput(karma), { passed: 398, failed: 2, skipped: 3, total: 691 });
  assert.deepEqual(countsFromOutput("Passed!  - Failed:     0, Passed:  2990, Skipped:    22, Total:  3012, Duration: 2 m - ReelHub.Tests.dll"), { failed: 0, passed: 2990, skipped: 22, total: 3012 });
  // .NET while it runs prints only its failures and skips.
  assert.deepEqual(countsFromOutput("  Failed Shop.Tests.A.B [12 ms]\n  Skipped Shop.Tests.A.C [1 ms]\n  Skipped Shop.Tests.A.D [1 ms]\n"), { failed: 1, skipped: 2 });
  assert.deepEqual(countsFromOutput("02:03 +487 -156: a\n02:04 +491 ~1 -156: Some tests failed."), { passed: 491, skipped: 1, failed: 156 });
  assert.deepEqual(countsFromOutput("Tests:       1 failed, 2 skipped, 30 passed, 33 total"), { failed: 1, passed: 30, skipped: 2, total: 33 });
  assert.deepEqual(countsFromOutput("      Tests  1 failed | 30 passed (31)\n"), { failed: 1, passed: 30, skipped: 0, total: 31 });
  assert.deepEqual(countsFromOutput("ℹ tests 347\nℹ pass 346\nℹ fail 1\nℹ skipped 0\n"), { passed: 346, failed: 1, skipped: 0, total: 347 });
  assert.deepEqual(countsFromOutput("Restoring packages...\nBuilding..."), {});
});

test("failing tests are found in the output with the lines after them, when a tool writes no report", () => {
  const karma = [
    "Chrome Headless 156.0.0.0 (Linux 0.0.0) InboxComponent shows the platform FAILED",
    "\tError: Expected 'instagram' to be 'whatsapp'.",
    "\t    at <Jasmine>",
    "Chrome Headless 156.0.0.0 (Linux 0.0.0): Executed 12 of 691 (1 FAILED) (0 secs)",
  ].join("\n");
  assert.deepEqual(failuresFromOutput(karma), [{ name: "InboxComponent shows the platform", message: "Error: Expected 'instagram' to be 'whatsapp'.\nat <Jasmine>" }]);
  const dotnet = [
    "  Failed Shop.Tests.CartTests.Totals [12 ms]",
    "  Error Message:",
    "   Assert.Equal() Failure: Expected 3, Actual 2",
    "  Stack Trace:",
    "     at Shop.Tests.CartTests.Totals()",
    "  Passed Shop.Tests.CartTests.Empty [1 ms]",
  ].join("\n");
  assert.deepEqual(failuresFromOutput(dotnet), [{ name: "Shop.Tests.CartTests.Totals", message: "Assert.Equal() Failure: Expected 3, Actual 2" }]);
  // A test named twice (Karma prints a failure again in its summary) is listed once; at most MAX_FAILURES.
  assert.equal(failuresFromOutput(`${karma}\n${karma}`).length, 1);
  const many = Array.from({ length: 50 }, (_, i) => `  Failed T.N${i} [1 ms]`).join("\n");
  assert.equal(failuresFromOutput(many).length, MAX_FAILURES);
});

test("a report gives passed, failed and skipped counts, and each failure's message", () => {
  const trx = `<TestRun><Results>
    <UnitTestResult testName="Cart_totals" outcome="Failed"><Output><ErrorInfo><Message>Assert.Equal() Failure&#xD;&#xA;Expected: 3&#xD;&#xA;Actual:   2</Message><StackTrace>at X</StackTrace></ErrorInfo></Output></UnitTestResult>
    <UnitTestResult testName="Cart_empty" outcome="Passed" />
    <UnitTestResult testName="Redis_up" outcome="NotExecuted" />
  </Results></TestRun>`;
  assert.deepEqual(reportDetails(trx), { passed: 1, failed: 1, skipped: 1, failures: [{ name: "Cart_totals", message: "Assert.Equal() Failure\nExpected: 3\nActual:   2" }] });
  const junit = `<testsuites><testsuite>
    <testcase classname="cart" name="totals"><failure message="expected 3 to equal 2">AssertionError: expected 3 to equal 2</failure></testcase>
    <testcase classname="cart" name="empty"/>
    <testcase classname="cart" name="later"><skipped/></testcase>
  </testsuite></testsuites>`;
  assert.deepEqual(reportDetails(junit), { passed: 1, failed: 1, skipped: 1, failures: [{ name: "cart.totals", message: "expected 3 to equal 2" }] });
  const dart = [
    { type: "suite", suite: { id: 1, path: "/work/mobile/test/a_test.dart" } },
    { type: "testStart", test: { id: 2, name: "loading /work/mobile/test/a_test.dart", suiteID: 1 } },
    { type: "testDone", testID: 2, result: "success" },
    { type: "testStart", test: { id: 3, name: "cart totals", suiteID: 1 } },
    { type: "error", testID: 3, error: "Expected: <3>\n  Actual: <2>", stackTrace: "..." },
    { type: "testDone", testID: 3, result: "failure" },
    { type: "testStart", test: { id: 4, name: "cart empty", suiteID: 1 } },
    { type: "testDone", testID: 4, result: "success" },
    { type: "testStart", test: { id: 5, name: "later", suiteID: 1 } },
    { type: "testDone", testID: 5, result: "success", skipped: true },
  ].map((e) => JSON.stringify(e)).join("\n");
  assert.deepEqual(reportDetails(dart), { passed: 1, failed: 1, skipped: 1, failures: [{ name: "mobile/test/a_test.dart: cart totals", message: "Expected: <3>\n  Actual: <2>" }] });
  assert.equal(reportDetails("not a report"), undefined);
});

test("a long name or message is cut, so a project cannot flood the screen", () => {
  const trx = `<UnitTestResult testName="${"n".repeat(500)}" outcome="Failed"><Message>${"m\n".repeat(400)}</Message></UnitTestResult>`;
  const [f] = reportDetails(trx)!.failures;
  assert.ok(f!.name.length <= 200);
  assert.ok(f!.message.split("\n").length <= 6 && f!.message.length <= 600);
});

test("a run is followed as its output comes: counts, failing names and its last line, read at most twice a second", () => {
  const run: LiveRun = { which: "changed code", state: "running", counts: {}, failures: [], lastLine: "" };
  let time = 0;
  let told = 0;
  const give = followOutput(run, () => told++, 500, () => time);
  give("Chrome Headless 156.0.0.0 (Linux 0.0.0): Executed 10 of 691 SUCCESS (0 secs)\n");
  assert.deepEqual(run.counts, { passed: 10, failed: 0, skipped: 0, total: 691 });
  assert.match(run.lastLine, /Executed 10 of 691/);
  time = 100;
  give("Chrome Headless 156.0.0.0 (Linux 0.0.0) Cart totals FAILED\n\tError: nope\n");
  assert.equal(told, 1, "not read again within half a second");
  time = 600;
  give("Chrome Headless 156.0.0.0 (Linux 0.0.0): Executed 11 of 691 (1 FAILED) (0 secs)\n");
  assert.equal(told, 2);
  assert.deepEqual(run.counts, { passed: 10, failed: 1, skipped: 0, total: 691 });
  assert.deepEqual(run.failures.map((f) => f.name), ["Cart totals"]);
  assert.equal(lastLine("a\n\n  b  \n\x1b[2K\n"), "b");
});

test("errors that stop the code building are found, once each, and listed first as failures", () => {
  // The real Karma output of ReelHub's spec 2 (2026-11-22): one type error, and no test ran.
  const karma = [
    "- Generating browser application bundles (phase: setup)...",
    "\x1b[91mError: src/app/features/settings/settings.component.ts:1132:33 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.\x1b[0m",
    "",
    "1132         this.toastService.error(this.whatsAppError);",
    "22 11 2026 20:59:13.608:ERROR [karma-server]: Error: Found 1 load error",
    "Error: src/app/features/settings/settings.component.ts:1132:33 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.",
  ].join("\n");
  assert.deepEqual(buildErrors(karma), [
    "src/app/features/settings/settings.component.ts:1132:33 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.",
  ]);
  const [first] = failuresFromOutput(karma);
  assert.deepEqual(first, {
    name: "Build error in src/app/features/settings/settings.component.ts:1132:33",
    message: "src/app/features/settings/settings.component.ts:1132:33 - error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'.",
  });
  // C# and Dart too; warnings are not errors.
  assert.deepEqual(
    buildErrors("/work/Shop/Cart.cs(12,5): error CS0103: The name 'x' does not exist [/work/Shop/Shop.csproj]\n/work/Shop/Cart.cs(3,1): warning CS0618: old\nlib/cart.dart:4:7: Error: Undefined name 'y'."),
    ["/work/Shop/Cart.cs(12,5): error CS0103: The name 'x' does not exist", "lib/cart.dart:4:7: Error: Undefined name 'y'."],
  );
  assert.deepEqual(buildErrors("All 12 tests passed"), []);
});
