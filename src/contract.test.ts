import assert from "node:assert/strict";
import { test } from "node:test";
import { describeContract, runContract } from "./contract.ts";
import type { BaseFile, ReadBase } from "./edits.ts";
import type { CodeCheck } from "./spec.ts";

const readBase: ReadBase = async (p): Promise<BaseFile> =>
  ({
    "src/cart.js": { text: 'function findCoupon() {\n  throw new Error("Unknown coupon: " + code);\n}\n' },
    "src/logo.js": { refused: "it is a symbolic link, and links are not followed" },
  })[p] ?? { missing: true };

const check = (id: string, file: string, pattern: string, must: CodeCheck["must"] = "match"): CodeCheck => ({
  id,
  file,
  pattern,
  must,
  why: `why ${id}`,
});

const proposed = new Map([
  ["src/checkout.js", "const a = 1;\r\ntry {\r\n  findCoupon();\r\n} catch {\r\n  return base;\r\n}\r\n"],
  ["test/checkout.test.js", 'test("unknown code", () => {\n  assert.equal(total([], [], "NOPE"), 0);\n});\n'],
]);

test("checks pass against the proposed files, with the line that matched", async () => {
  const result = await runContract(
    {
      checks: [
        check("calls-total", "test/checkout.test.js", "total\\("),
        check("no-eval", "src/checkout.js", "eval\\(", "not match"),
        check("line-end", "src/checkout.js", "^} catch \\{$"),
      ],
      forYou: ["A known code still gives the discount."],
    },
    proposed,
    readBase,
  );
  assert.equal(result.passed, true);
  assert.deepEqual(
    result.checks.map((c) => [c.id, c.passed, c.source, c.match?.line, c.match?.text]),
    [
      ["calls-total", true, "proposal", 2, '  assert.equal(total([], [], "NOPE"), 0);'],
      ["no-eval", true, "proposal", undefined, undefined],
      ["line-end", true, "proposal", 4, "} catch {"],
    ],
    "$ matches at the end of a CRLF line",
  );
  assert.deepEqual(result.forYou, ["A known code still gives the discount."]);
});

test("a must-not-match check fails on the line that matches", async () => {
  const result = await runContract(
    { checks: [check("no-try", "src/checkout.js", "try \\{", "not match")], forYou: [] },
    proposed,
    readBase,
  );
  assert.equal(result.passed, false);
  assert.deepEqual(result.checks[0]!.match, { line: 2, text: "try {" });
  assert.equal(result.checks[0]!.reason, "the pattern matches line 2, and must not");
});

test("a file the proposal did not touch is checked at the base, and says so", async () => {
  const result = await runContract(
    {
      checks: [
        check("still-throws", "src/cart.js", 'throw new Error\\("Unknown coupon: "'),
        check("never-there", "src/cart.js", "return null;"),
      ],
      forYou: [],
    },
    proposed,
    readBase,
  );
  assert.deepEqual(
    result.checks.map((c) => [c.id, c.passed, c.source, c.match?.line, c.reason]),
    [
      ["still-throws", true, "base", 2, undefined],
      ["never-there", false, "base", undefined, "the pattern does not match the file"],
    ],
  );
});

test("a check on a file that is not there, or cannot be read, fails whatever it asks", async () => {
  const result = await runContract(
    {
      checks: [
        check("gone-match", "src/removed.js", "x"),
        check("gone-not-match", "src/removed.js", "eval\\(", "not match"),
        check("link", "src/logo.js", "x", "not match"),
      ],
      forYou: [],
    },
    proposed,
    readBase,
  );
  assert.equal(result.passed, false);
  assert.deepEqual(
    result.checks.map((c) => [c.id, c.passed, c.source, c.reason]),
    [
      ["gone-match", false, "missing", "the file is not in the proposed change or the base"],
      ["gone-not-match", false, "missing", "the file is not in the proposed change or the base"],
      ["link", false, "unreadable", "the file cannot be checked: it is a symbolic link, and links are not followed"],
    ],
  );
});

test("the contract reads as one line per check, then the checks for a person", async () => {
  const result = await runContract(
    {
      checks: [
        check("calls-total", "test/checkout.test.js", "total\\("),
        check("still-throws", "src/cart.js", "return null;"),
      ],
      forYou: ["Pay with an unknown code."],
    },
    proposed,
    readBase,
  );
  assert.equal(
    describeContract(result),
    [
      "Contract: 1 of 2 code checks passed.",
      '  PASS calls-total: test/checkout.test.js:2 must match /total\\(/: assert.equal(total([], [], "NOPE"), 0);',
      "  FAIL still-throws: src/cart.js (not changed by the proposal) must match /return null;/: the pattern does not match the file. Why it matters: why still-throws",
      "For you to check:",
      "  - Pay with an unknown code.",
    ].join("\n"),
  );
});
