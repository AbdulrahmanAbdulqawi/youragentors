import assert from "node:assert/strict";
import { test } from "node:test";
import { type GoldenCase, loadGoldenSet, score } from "./golden.ts";

const base: GoldenCase = {
  id: "port",
  question: "Which port?",
  expected: "4321",
  expect: ["4321"],
  cite: ["serve.mjs", "README.md"],
  dontKnow: false,
};
const cited = (path: string) => [{ path, startLine: 1, endLine: 2 }];

test("passes when the answer matches and cites an expected file", () => {
  const verdict = score(base, { answer: "Port 4321 [serve.mjs:24].", outcome: "answered", citations: cited("serve.mjs") });
  assert.deepEqual(verdict, { pass: true, reasons: [] });
});

test("fails on a wrong fact, a wrong source, or a withheld answer", () => {
  const wrongFact = score(base, { answer: "Port 8080.", outcome: "answered", citations: cited("serve.mjs") });
  assert.equal(wrongFact.pass, false);
  assert.match(wrongFact.reasons[0]!, /does not match/);

  const wrongSource = score(base, { answer: "Port 4321.", outcome: "answered", citations: cited("styles.css") });
  assert.equal(wrongSource.pass, false);
  assert.match(wrongSource.reasons[0]!, /cited styles\.css/);

  for (const outcome of ["dont_know", "weak_retrieval", "ungrounded"] as const) {
    assert.equal(score(base, { answer: "I don't know.", outcome, citations: [] }).pass, false, outcome);
  }
});

test("every pattern must match, case-insensitively", () => {
  const c = { ...base, expect: ["coolify", "\\b80\\b"], cite: [] };
  assert.equal(score(c, { answer: "Deployed with Coolify on port 80.", outcome: "answered", citations: [] }).pass, true);
  assert.equal(score(c, { answer: "Deployed with Coolify on port 8080.", outcome: "answered", citations: [] }).pass, false);
});

test("a dontKnow case passes only when the answer is declined", () => {
  const c = { ...base, expect: [], cite: [], dontKnow: true };
  assert.equal(score(c, { answer: "I don't know.", outcome: "dont_know", citations: [] }).pass, true);
  assert.equal(score(c, { answer: "I don't know.", outcome: "weak_retrieval", citations: [] }).pass, true);
  assert.equal(score(c, { answer: "It uses Postgres [a.js:1].", outcome: "answered", citations: cited("a.js") }).pass, false);
});

test("the AaMa golden set loads and is well formed", async () => {
  const golden = await loadGoldenSet("golden/aama.json");
  assert.equal(golden.repo, "aama");
  assert.ok(golden.cases.length >= 5 && golden.cases.length <= 10);
  assert.ok(golden.cases.filter((c) => c.dontKnow).length >= 1);
  assert.equal(new Set(golden.cases.map((c) => c.id)).size, golden.cases.length);
});
