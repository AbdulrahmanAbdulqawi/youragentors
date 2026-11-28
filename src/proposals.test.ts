import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { builtOnFile, chainOf, findReadyChain, findReadyProposal, listProposals, ProposalNotFound, readBuiltOn, readProposal, recordPullRequest, saveProposal } from "./proposals.ts";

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
    assert.equal(one.fromLesson, null, "made on the Implement page, not sent from a lesson");
    assert.equal(one.handoff, "Done.");
    assert.equal(one.title, "Raise a to 2", "the page is headed by the spec's title");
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

test("the newest ready proposal of a spec on a base is found to build on; others are passed over", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-proposals-"));
  try {
    const base = "a9be9537ee896b2c1e0806f46343a0573417a962";
    const spec = '{"goal":"Raise a to 2."}';
    const save = (when: string, over: Record<string, unknown>, files: Record<string, string> = {}) =>
      saveProposal(dir, "shop", base, { "result.json": result(over), "spec.json": spec, "change.patch": `diff ${when}\n`, ...files }, new Date(when));
    const old = await save("2026-11-22T10:00:00.000Z", {});
    const good = await save("2026-11-22T11:00:00.000Z", {});
    await save("2026-11-22T12:00:00.000Z", { status: "not ready" });
    await save("2026-11-22T13:00:00.000Z", { stackedOn: ["spec-1"] });
    await save("2026-11-22T14:00:00.000Z", {}, { "spec.json": '{"goal":"Something else."}' });
    await save("2026-11-22T15:00:00.000Z", {}, { "change.patch": "" });
    await save("2026-11-22T16:00:00.000Z", { baseCommit: "a9be953" + "0".repeat(33) });
    await saveProposal(dir, "other", base, { "result.json": result(), "spec.json": spec, "change.patch": "diff\n" }, new Date("2026-11-22T17:00:00.000Z"));
    const same = (text: string) => JSON.parse(text).goal === "Raise a to 2.";
    assert.deepEqual(await findReadyProposal(dir, "shop", base, same), { id: good.id, patch: "diff 2026-11-22T11:00:00.000Z\n" }, "the newest that is ready, unstacked, the same spec, on this exact base");
    assert.notEqual(good.id, old.id);
    assert.equal(await findReadyProposal(dir, "shop", "b".repeat(40), same), undefined, "another base");
    assert.equal(await findReadyProposal(dir, "shop", base, () => false), undefined, "another spec");
    assert.equal(await findReadyProposal(path.join(dir, "missing"), "shop", base, same), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ready proposal built on others is found with its exact chain, checked file for file, and its family tree saved (2026-11-23)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-proposals-"));
  try {
    const base = "a9be9537ee896b2c1e0806f46343a0573417a962";
    const onSpec3 = "b".repeat(40);
    const onSpec4 = "c".repeat(40);
    const spec = (n: number) => `{"goal":"Spec ${n}."}`;
    const save = (n: number, when: string, commit: string, over: Record<string, unknown> = {}, files: Record<string, string> = {}) =>
      saveProposal(dir, "shop", commit, { "result.json": result({ baseCommit: commit, ...over }), "spec.json": spec(n), "change.patch": `diff spec-${n} ${when}\n`, ...files }, new Date(when));
    // The WhatsApp plan's shape: spec 1 on the base, spec 3 on spec 1, spec 4 on spec 3; none saved its family tree.
    const p1 = await save(1, "2026-11-22T19:20:00.000Z", base);
    const p3 = await save(3, "2026-11-22T19:39:00.000Z", onSpec3, { stackedOn: ["spec-1"] });
    const p4 = await save(4, "2026-11-22T20:19:00.000Z", onSpec4, { stackedOn: ["spec-3"] });
    // A newer spec 4 whose chain does not rebuild to what it was tested on: passed over.
    await save(4, "2026-11-22T21:00:00.000Z", "d".repeat(40), { stackedOn: ["spec-3"] });
    const checked: string[] = [];
    const deps = {
      sameSpec: (name: string, text: string) => JSON.parse(text).goal === `Spec ${name.slice(5)}.`,
      // What each stacked commit gives: spec 1 then 3 is what spec 4 was tested on, spec 1 alone what spec 3 was.
      sameFiles: async (patches: readonly { name: string; patch: string }[], testedOn: string) => {
        checked.push(`${patches.map((p) => p.name).join("+")} = ${testedOn.slice(0, 1)}`);
        const names = patches.map((p) => p.name).join("+");
        return (names === "spec-1" && testedOn === onSpec3) || (names === "spec-1+spec-3" && testedOn === onSpec4);
      },
    };
    const found = await findReadyChain(dir, "shop", base, "spec-4", deps);
    assert.ok("found" in found, JSON.stringify(found));
    assert.equal(found.found.proposalId, p4.id, "the newest whose chain checks out");
    assert.deepEqual(found.found.chain.map((l) => [l.spec, l.proposalId]), [["spec-1", p1.id], ["spec-3", p3.id]], "bottom first, each exactly");
    assert.equal(found.found.chain[1]!.patch, "diff spec-3 2026-11-22T19:39:00.000Z\n");
    assert.ok(checked.includes("spec-1+spec-3 = d") && checked.includes("spec-1+spec-3 = c"), checked.join(", "));
    // Worked out and checked: saved, so next time it is known.
    const saved = await readBuiltOn(p4.folder);
    assert.deepEqual(saved?.builtOn, [{ spec: "spec-1", proposalId: p1.id }, { spec: "spec-3", proposalId: p3.id }]);
    assert.equal(saved?.how, "worked out");
    assert.equal(saved?.testedOn, onSpec4);
    assert.deepEqual((await readBuiltOn(p3.folder))?.builtOn, [{ spec: "spec-1", proposalId: p1.id }]);
    assert.deepEqual((await chainOf(dir, p4.id)).map((l) => l.proposalId), [p1.id, p3.id]);

    // The next time the saved family tree is used, and still checked.
    checked.length = 0;
    const again = await findReadyChain(dir, "shop", base, "spec-4", deps);
    assert.ok("found" in again && again.found.proposalId === p4.id);
    assert.ok(checked.includes("spec-1+spec-3 = c"));

    // Spec 1 has changed in the plan since: nothing built on its old proposal is used.
    const changed = await findReadyChain(dir, "shop", base, "spec-4", { ...deps, sameSpec: (name, text) => name !== "spec-1" && deps.sameSpec(name, text) });
    assert.ok("why" in changed && /spec-1 has changed since it was built on/.test(changed.why), JSON.stringify(changed));
    // On another base, nothing.
    const elsewhere = await findReadyChain(dir, "shop", "e".repeat(40), "spec-4", deps);
    assert.ok("why" in elsewhere, JSON.stringify(elsewhere));
    // A recorded family tree is kept as it was written.
    assert.match(builtOnFile([{ spec: "spec-1", proposalId: p1.id }], base, "recorded"), /"how": "recorded"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
