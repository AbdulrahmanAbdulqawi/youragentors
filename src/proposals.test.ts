import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listProposals, ProposalNotFound, readProposal, recordPullRequest, saveProposal } from "./proposals.ts";

const result = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: "ready",
    headline: "Ready for you to look at: 2 files changed.",
    goal: "Raise a to 2.",
    repoRoot: "/code/shop",
    base: "main",
    baseCommit: "a9be9537ee896b2c1e0806f46343a0573417a962",
    costUsd: 0.097,
    durationMs: 20000,
    implementer: { ok: true, toolCalls: ["read_file(a)"] },
    edits: { files: ["a.js", "test/a.test.js"], created: ["test/a.test.js"], refused: [] },
    contract: { checks: [{ id: "c1", file: "a.js", must: "match", pattern: "2", why: "w", passed: true, match: { line: 1, text: "a = 2" } }] },
    review: {
      counts: { blocker: 0, "should-fix": 0, nit: 1 },
      issues: [{ title: "nit" }],
      leftOut: [
        { reason: "low confidence", finding: { reviewer: "security", title: "maybe a leak", confidence: 0.45 } },
        { reason: "duplicate", finding: { reviewer: "tests", title: "nit again" } },
      ],
      reviewers: [{ reviewer: "tests", ok: true, findings: 1 }],
    },
    ...over,
  });

test("a saved proposal is listed newest first and read back whole; nothing is overwritten", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-proposals-"));
  try {
    const files = { "result.json": result(), "spec.json": '{"title":"Raise a to 2","goal":"Raise a to 2.","files":["a.js"]}', "handoff.md": "# Handoff from the implementer\n\nDone.\n", "change.patch": "diff --git a/a.js b/a.js\n" };
    const older = await saveProposal(dir, "shop", "a9be9537ee", files, new Date("2026-11-18T11:00:51.059Z"));
    const newer = await saveProposal(dir, "shop", "a9be9537ee", { "result.json": result({ status: "not ready", headline: "Not ready: x." }) }, new Date("2026-11-18T12:00:00.000Z"));
    assert.equal(older.id, "shop-a9be953-2026-11-18T11-00-51-059Z");
    await assert.rejects(saveProposal(dir, "shop", "a9be9537ee", files, new Date("2026-11-18T11:00:51.059Z")), /EEXIST/);

    // Not proposals: a folder without result.json, a file, an unreadable result.
    mkdirSync(path.join(dir, "empty"));
    writeFileSync(path.join(dir, "notes.txt"), "x");
    mkdirSync(path.join(dir, "broken"));
    writeFileSync(path.join(dir, "broken", "result.json"), "{");

    const list = await listProposals(dir);
    assert.deepEqual(list.map((p) => [p.id, p.status]), [[newer.id, "not ready"], [older.id, "ready"]]);
    assert.deepEqual(
      { project: list[1]!.project, startedAt: list[1]!.startedAt, files: list[1]!.files, checks: `${list[1]!.checksPassed}/${list[1]!.checksTotal}` },
      { project: "shop", startedAt: "2026-11-18T11:00:51.059Z", files: 2, checks: "1/1" },
    );

    const one = await readProposal(dir, older.id);
    assert.equal(one.handoff, "Done.");
    assert.equal(one.patch, "diff --git a/a.js b/a.js\n");
    assert.equal(one.applyCommand, `git -C "/code/shop" apply "${path.join(dir, older.id, "change.patch")}"`);
    assert.deepEqual(one.checks[0], { id: "c1", file: "a.js", must: "match", pattern: "2", why: "w", passed: true, line: 1, text: "a = 2", reason: undefined });
    assert.equal(one.review!.reviewers[0]!.findings, 1);
    // A finding the reviewer was not sure of is shown, not hidden; a duplicate is not shown twice.
    assert.deepEqual(one.review!.unsure, [{ reviewer: "security", title: "maybe a leak", confidence: 0.45 }]);
    assert.deepEqual([list[1]!.title, list[0]!.title], ["Raise a to 2", ""], "the spec's title, or empty without a spec");
    assert.equal((await readProposal(dir, newer.id)).patch, null, "no patch, no apply command");
    assert.equal((await readProposal(dir, newer.id)).applyCommand, null);

    assert.equal(one.pullRequest, null);
    await recordPullRequest(older.folder, { url: "https://github.com/acme/shop/pull/7", branch: "devcrew/x", commit: "abc" }, new Date("2026-11-18T13:00:00Z"));
    assert.deepEqual((await readProposal(dir, older.id)).pullRequest, { url: "https://github.com/acme/shop/pull/7", branch: "devcrew/x", commit: "abc", openedAt: "2026-11-18T13:00:00.000Z" });
    assert.deepEqual((await listProposals(dir)).map((p) => p.pullRequest), [false, true], "the list knows which has a pull request");
    await assert.rejects(recordPullRequest(older.folder, { url: "u", branch: "b", commit: "c" }), /EEXIST/, "one proposal, one pull request");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a plain folder name inside proposals/ can be read", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-proposals-"));
  const outside = mkdtempSync(path.join(tmpdir(), "devcrew-outside-"));
  try {
    writeFileSync(path.join(outside, "result.json"), result());
    for (const id of ["..", "../x", `..${path.sep}${path.basename(outside)}`, "/etc", "a/b", "-rf", "", "x..y", "missing"]) {
      await assert.rejects(readProposal(dir, id), ProposalNotFound, JSON.stringify(id));
    }
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(await listProposals(path.join(dir, "not-there")), [], "no proposals/ yet is an empty list");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
