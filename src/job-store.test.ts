import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadJobs, saveJob } from "./job-store.ts";

// Asked for by Abdulrahman, 2026-11-22: a restart of the screen lost an open plan with its questions and approvals.
test("jobs kept on disk come back after a restart; one that was running comes back as stopped, saying so", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-jobs-"));
  try {
    const now = new Date("2026-11-22T15:00:00Z");
    const plan = {
      id: "aaaaaaaaaaaa", kind: "plan", state: "done" as "running" | "done" | "failed", message: "The plan is ready.", startedAt: "2026-11-22T14:00:00.000Z",
      plan: { specs: [{ number: 1 }], saved: { specs: [{ number: 1, spec: { goal: "edited" } }], approved: { 1: { allowanceUsd: 6 } } } },
    };
    const run = { id: "bbbbbbbbbbbb", kind: "implement", state: "running" as "running" | "done" | "failed", message: "Writing.", startedAt: "2026-11-22T14:30:00.000Z" };
    await saveJob(dir, plan);
    await saveJob(dir, run);
    assert.deepEqual(readdirSync(dir).sort(), ["aaaaaaaaaaaa.json", "bbbbbbbbbbbb.json"], "one whole file each, no leftover temp file");

    const back = await loadJobs<typeof run & { plan?: unknown }>(dir, now);
    assert.deepEqual(back.map((j) => [j.id, j.state]), [["bbbbbbbbbbbb", "failed"], ["aaaaaaaaaaaa", "done"]], "newest first");
    assert.match(back[0]!.message, /DevCrew was stopped while this was running/);
    // Marked as cut off, so the screen can offer to carry it on from its saved steps (2026-11-22); a finished one is not.
    assert.deepEqual(back.map((j) => (j as { cutOff?: boolean }).cutOff ?? false), [true, false]);
    assert.deepEqual(back[1]!.plan, plan.plan, "the plan with the person's edits and approvals");

    // Old jobs, broken files and names that are not job ids are left out, never thrown on.
    await saveJob(dir, { ...plan, id: "cccccccccccc", startedAt: "2026-09-01T00:00:00.000Z" });
    writeFileSync(path.join(dir, "dddddddddddd.json"), "{ broken");
    writeFileSync(path.join(dir, "../escape.json"), "{}");
    writeFileSync(path.join(dir, "notes.json"), JSON.stringify({ id: "notes" }));
    assert.deepEqual((await loadJobs(dir, now)).map((j) => j.id), ["bbbbbbbbbbbb", "aaaaaaaaaaaa"]);
    assert.deepEqual(await loadJobs(path.join(dir, "none-yet"), now), [], "no folder yet: no jobs");
    await assert.rejects(saveJob(dir, { ...plan, id: "../x" }), /not a job id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.join(dir, "../escape.json"), { force: true });
  }
});

test("many saves of one job at once all succeed, and the last one is what is kept (2026-11-23)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-jobs-"));
  try {
    const id = "0123456789ab";
    await Promise.all(Array.from({ length: 40 }, (_, i) => saveJob(dir, { id, state: "done", message: `save ${i}`, startedAt: "2026-11-23T00:00:00.000Z" })));
    const [job] = await loadJobs(dir, new Date("2026-11-23T01:00:00.000Z"));
    assert.equal(job!.message, "save 39");
    assert.deepEqual(readdirSync(dir), [`${id}.json`], "no temporary file left");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
