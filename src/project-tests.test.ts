import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "./db.ts";
import { checkProjectTests, getProjectTests, parseTestCommand, setProjectTests } from "./project-tests.ts";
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
