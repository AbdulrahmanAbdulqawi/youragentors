import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "./db.ts";
import { checkProjectTests, getProjectTests, getTestSuites, parseTestCommand, setProjectTests } from "./project-tests.ts";
import { SandboxError } from "./sandbox.ts";

test("a test command is plain words or a JSON array, never shell syntax", () => {
  assert.deepEqual(parseTestCommand("  dotnet test   --logger trx;LogFileName=r.trx "), ["dotnet", "test", "--logger", "trx;LogFileName=r.trx"]);
  assert.deepEqual(parseTestCommand('["node", "--test", "a test dir"]'), ["node", "--test", "a test dir"]);
  for (const bad of ["", "   ", 'npm test -- --grep "x"', "npm test $HOME", "node `id`", "node a\\b", "[1]", "[]", "[\"\"]", "[nope"]) {
    assert.throws(() => parseTestCommand(bad), SandboxError, JSON.stringify(bad));
  }
});

test("a setup is checked against the sandbox's allowlists", () => {
  checkProjectTests({ image: "devcrew-test/shop", command: ["dotnet", "test"] });
  assert.throws(() => checkProjectTests({ image: "devcrew-test/shop", command: ["bash", "-c", "x"] }), /must start with one of/);
  assert.throws(() => checkProjectTests({ image: "ubuntu", command: ["npm", "test"] }), /not allowed/);
  assert.throws(() => checkProjectTests({ image: "devcrew-test/shop", command: ["npm", ..."x".repeat(41).split("")] }), /too long/);
});

test("a setup is stored with the project, read back, and cleared; an unknown project is refused", async () => {
  const rows = new Map<string, { test_image: string | null; test_command: string[] | null }>([["shop", { test_image: null, test_command: null }]]);
  const db = {
    query: async (sql: string, params: unknown[]) => {
      const row = rows.get(params[0] as string);
      if (sql.startsWith("SELECT")) return row ? { rowCount: 1, rows: [row] } : { rowCount: 0, rows: [] };
      if (!row) return { rowCount: 0, rows: [] };
      row.test_image = params[1] as string | null;
      row.test_command = params[2] === null ? null : JSON.parse(params[2] as string);
      return { rowCount: 1, rows: [] };
    },
  } as unknown as Db;
  assert.equal(await getProjectTests(db, "shop"), undefined);
  await setProjectTests(db, "shop", { image: "devcrew-test/shop", command: ["node", "--test"] });
  assert.deepEqual(await getProjectTests(db, "shop"), { image: "devcrew-test/shop", command: ["node", "--test"] });
  await assert.rejects(setProjectTests(db, "shop", { image: "devcrew-test/shop", command: ["curl", "x"] }), /must start with one of/);
  assert.deepEqual(await getProjectTests(db, "shop"), { image: "devcrew-test/shop", command: ["node", "--test"] }, "a refused setup changes nothing");
  await setProjectTests(db, "shop", null);
  assert.equal(await getProjectTests(db, "shop"), undefined);
  await assert.rejects(setProjectTests(db, "nope", { image: "devcrew-test/x", command: ["npm", "test"] }), /no project called "nope"/);
  await assert.rejects(getProjectTests(db, "nope"), /no project called "nope"/);
});

test("the suites a change is tested with (v5, E3): a person's setup wins; else every suite found, in its box when ready", async () => {
  const state: { manual: { test_image: string; test_command: string[] } | null; found: unknown; boxes: { suite: string; image: string; state: string }[] } = {
    manual: null,
    found: null,
    boxes: [],
  };
  const db = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT test_image")) return { rowCount: 1, rows: [state.manual ?? { test_image: null, test_command: null }] };
      if (sql.startsWith("SELECT detected_tests")) return { rowCount: 1, rows: [{ detected_tests: state.found }] };
      if (sql.includes("FROM test_boxes")) return { rowCount: state.boxes.length, rows: state.boxes };
      throw new Error(`unexpected ${sql}`);
    },
  } as unknown as Db;
  const suite = (kind: string, path: string, extra: Record<string, unknown> = {}) => ({ kind, runner: kind === "node" ? "karma" : "xunit", path, testFiles: 1, needsBrowser: false, services: [], ...extra });

  assert.deepEqual(await getTestSuites(db, "shop"), [], "never scanned: no tests");
  state.found = { suites: [] };
  assert.deepEqual(await getTestSuites(db, "shop"), [], "scanned, none found");

  state.found = {
    suites: [
      suite("dotnet", "Shop.Tests/Shop.Tests.csproj", { version: "8.0" }),
      suite("node", "shop.client"),
      suite("flutter", "mobile", { runner: "flutter" }),
      suite("python", "."),
    ],
  };
  state.boxes = [
    { suite: "dotnet-shop.tests", image: "devcrew-test/shop-dotnet-shop.tests:aaaa", state: "ready" },
    { suite: "node-shop.client", image: "devcrew-test/shop-node-shop.client:bbbb", state: "failed" },
    { suite: "flutter-mobile", image: "devcrew-test/shop-flutter-mobile:cccc", state: "building" },
  ];
  assert.deepEqual(await getTestSuites(db, "shop"), [
    { name: ".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", image: "devcrew-test/shop-dotnet-shop.tests:aaaa", command: ["/devcrew/run-tests"] },
    { name: "Node (karma) in shop.client", image: "devcrew-test/shop-node-shop.client:bbbb", command: ["/devcrew/run-tests"], unavailable: "its test box failed to build (see the Projects page)" },
    { name: "Flutter (flutter) in mobile", image: "devcrew-test/shop-flutter-mobile:cccc", command: ["/devcrew/run-tests"], unavailable: "its test box is still being built" },
    { name: "Python (xunit) in .", image: "", command: ["/devcrew/run-tests"], unavailable: "its test box was never built (refresh the project)" },
  ]);

  state.manual = { test_image: "devcrew-test/shop", test_command: ["node", "--test"] };
  assert.deepEqual(await getTestSuites(db, "shop"), [{ name: "your test setup", image: "devcrew-test/shop", command: ["node", "--test"] }], "a person's setup wins");
});
