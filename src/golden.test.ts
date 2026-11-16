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

test("a dontKnow case with patterns also accepts a cited answer that rejects the premise", () => {
  const c = { ...base, cite: [], dontKnow: true, expect: ["(no|not|couldn't find)[^.]{0,80}elasticsearch"] };
  const answered = (answer: string) => score(c, { answer, outcome: "answered", citations: cited("a.dart") });
  assert.equal(score(c, { answer: "I don't know.", outcome: "dont_know", citations: [] }).pass, true);
  assert.equal(answered("I couldn't find an Elasticsearch index; search runs on the phone [a.dart:1].").pass, true);
  assert.equal(answered("The Elasticsearch index uses three shards [a.dart:1].").pass, false);
  // Withheld for lacking citations: not a pass.
  assert.equal(score(c, { answer: "There is no Elasticsearch.", outcome: "ungrounded", citations: [] }).pass, false);
});

test("a cite entry ending in a slash accepts any file under that folder", () => {
  const c = { ...base, cite: ["mobile/", "README.md"] };
  const answer = { answer: "Port 4321.", outcome: "answered" as const };
  assert.equal(score(c, { ...answer, citations: cited("mobile/lib/core/api.dart") }).pass, true);
  assert.equal(score(c, { ...answer, citations: cited("README.md") }).pass, true);
  assert.equal(score(c, { ...answer, citations: cited("mobile.md") }).pass, false);
  assert.equal(score(c, { ...answer, citations: cited("docs/README.md") }).pass, false);
});

for (const [file, repo] of [["golden/aama.json", "aama"], ["golden/reelhub.json", "reelhub"]] as const) {
  test(`the ${repo} golden set loads and is well formed`, async () => {
    const golden = await loadGoldenSet(file);
    assert.equal(golden.repo, repo);
    assert.ok(golden.cases.length >= 5 && golden.cases.length <= 10);
    assert.ok(golden.cases.filter((c) => c.dontKnow).length >= 1);
    assert.equal(new Set(golden.cases.map((c) => c.id)).size, golden.cases.length);
  });
}
