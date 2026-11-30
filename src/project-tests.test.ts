import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Db } from "./db.ts";
import type { FoundSuite } from "./detect-tests.ts";
import { checkProjectTests, getProjectTests, getTestSuites, parseTestCommand, setProjectTests } from "./project-tests.ts";
import { SandboxError } from "./sandbox.ts";
import { currentRecipes } from "./test-boxes.ts";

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
  const state: {
    manual: { test_image: string; test_command: string[] } | null;
    found: unknown;
    boxes: { suite: string; image: string; state: string }[];
    owner?: { owner: string; trusted: boolean | null; blocked: boolean | null };
  } = {
    manual: null,
    found: null,
    boxes: [],
  };
  const db = {
    query: async (sql: string) => {
      if (sql.includes("FROM project_owners")) return { rowCount: state.owner ? 1 : 0, rows: state.owner ? [state.owner] : [] };
      if (sql.startsWith("SELECT test_image")) return { rowCount: 1, rows: [state.manual ?? { test_image: null, test_command: null }] };
      if (sql.startsWith("SELECT root, detected_tests")) return { rowCount: 1, rows: [{ root: "/not/read", detected_tests: state.found }] };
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
    // Ready, but its recipe (and with it the run script handed to the box) could not be read here: not run on a guess.
    // A .NET box is marked: migrations are made in it (2026-11-23).
    { name: ".NET 8.0 (xunit) in Shop.Tests/Shop.Tests.csproj", image: "devcrew-test/shop-dotnet-shop.tests:aaaa", command: ["/devcrew/run-tests"], scope: { folder: "Shop.Tests", own: false }, dotnet: true, unavailable: "DevCrew has no run script for its test box (refresh the project)" },
    // A Node box's packages volume goes with it (mounted at shop.client/node_modules when it runs).
    { name: "Node (karma) in shop.client", image: "devcrew-test/shop-node-shop.client:bbbb", command: ["/devcrew/run-tests"], scope: { folder: "shop.client", own: true }, packages: { volume: "devcrew-pkgs-shop-node-shop.client-bbbb", dir: "shop.client" }, unavailable: "its test box failed to build (see the Projects page)" },
    { name: "Flutter (flutter) in mobile", image: "devcrew-test/shop-flutter-mobile:cccc", command: ["/devcrew/run-tests"], scope: { folder: "mobile", own: true }, unavailable: "its test box is still being built" },
    // Each with its scope (2026-11-22): the separate apps own their folders; .NET and a suite at the top do not.
    { name: "Python (xunit) in .", image: "", command: ["/devcrew/run-tests"], scope: { folder: ".", own: false }, unavailable: "its test box was never built (refresh the project)" },
  ]);

  state.manual = { test_image: "devcrew-test/shop", test_command: ["node", "--test"] };
  assert.deepEqual(await getTestSuites(db, "shop"), [{ name: "your test setup", image: "devcrew-test/shop", command: ["node", "--test"] }], "a person's setup wins");

  // Decision D19 (G-D3): a project of someone who signed in with GitHub runs no tests here unless the owner trusts them.
  const setup = [{ name: "your test setup", image: "devcrew-test/shop", command: ["node", "--test"] }];
  state.owner = { owner: "owner", trusted: null, blocked: null };
  assert.deepEqual(await getTestSuites(db, "shop"), setup, "claimed by the owner");
  state.owner = { owner: "github:5001", trusted: false, blocked: false };
  assert.deepEqual(await getTestSuites(db, "shop"), [], "a person not trusted: no tests");
  state.owner = { owner: "github:5001", trusted: null, blocked: null };
  assert.deepEqual(await getTestSuites(db, "shop"), [], "a person who is not in people: no tests");
  state.owner = { owner: "github:5001", trusted: true, blocked: false };
  assert.deepEqual(await getTestSuites(db, "shop"), setup, "a trusted person");
  state.owner = { owner: "github:5001", trusted: true, blocked: true };
  assert.deepEqual(await getTestSuites(db, "shop"), [], "trusted but blocked: no tests");
});

test("a ready box built from an older DevCrew recipe is not used: the change is not called tested by an out-of-date box", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "devcrew-recipes-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.autocrlf=false", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    mkdirSync(path.join(root, "Shop.Tests"));
    writeFileSync(path.join(root, "Shop.Tests", "Shop.Tests.csproj"), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup></Project>');
    mkdirSync(path.join(root, "web"));
    writeFileSync(path.join(root, "web", "package.json"), "{}");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
    const commit = git("rev-parse", "HEAD").trim();
    const suites: FoundSuite[] = [
      { kind: "dotnet", runner: "xunit", path: "Shop.Tests/Shop.Tests.csproj", version: "8.0", testFiles: 1, needsBrowser: false, services: [] },
      { kind: "node", runner: "jest", path: "web", testFiles: 1, needsBrowser: false, services: [] },
    ];
    const now = await currentRecipes("shop", root, commit, suites);
    assert.equal(now.size, 2, "both suites have a recipe");
    const boxes = [
      { suite: "dotnet-shop.tests", image: "devcrew-test/shop-dotnet-shop.tests:aaaa", state: "ready", commit_sha: commit, recipe_hash: now.get("dotnet-shop.tests")!.hash },
      { suite: "node-web", image: "devcrew-test/shop-node-web:bbbb", state: "ready", commit_sha: commit, recipe_hash: "0123456789abcdef" },
    ];
    const db = {
      query: async (sql: string) => {
        if (sql.includes("FROM project_owners")) return { rowCount: 0, rows: [] };
        if (sql.startsWith("SELECT test_image")) return { rowCount: 1, rows: [{ test_image: null, test_command: null }] };
        if (sql.startsWith("SELECT root, detected_tests")) return { rowCount: 1, rows: [{ root, detected_tests: { suites } }] };
        if (sql.includes("FROM test_boxes")) return { rowCount: boxes.length, rows: boxes };
        throw new Error(`unexpected ${sql}`);
      },
    } as unknown as Db;
    const got = await getTestSuites(db, "shop");
    assert.equal(got[0]!.unavailable, undefined, "built from today's recipe: used");
    assert.match(got[0]!.script ?? "", /dotnet test/, "with today's run script, handed to the box for the run");
    assert.match(got[1]!.unavailable ?? "", /older DevCrew recipe .*refresh the project/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a suite whose tests start their own containers is listed as unable to run, never run in the sealed box", async () => {
  const suites: FoundSuite[] = [
    { kind: "dotnet", runner: "xunit", path: "Api.Tests/Api.Tests.csproj", version: "10.0", testFiles: 3, needsBrowser: false, services: ["docker"] },
  ];
  const db = {
    query: async (sql: string) => {
      if (sql.includes("FROM project_owners")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("SELECT test_image")) return { rowCount: 1, rows: [{ test_image: null, test_command: null }] };
      if (sql.startsWith("SELECT root, detected_tests")) return { rowCount: 1, rows: [{ root: "/not/read", detected_tests: { suites } }] };
      if (sql.includes("FROM test_boxes")) return { rowCount: 1, rows: [{ suite: "dotnet-api.tests", image: "devcrew-test/x:1", state: "ready", commit_sha: null, recipe_hash: null }] };
      throw new Error(`unexpected ${sql}`);
    },
  } as unknown as Db;
  const [only] = await getTestSuites(db, "shop");
  assert.match(only!.unavailable ?? "", /start their own database or services in Docker \(Testcontainers\)/);
  assert.equal(only!.runYourself, true, "a person runs it; it does not keep the change from being ready");
});
