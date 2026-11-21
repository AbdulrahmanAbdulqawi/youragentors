// The sandbox with a fake docker: the copy (git archive, tar) is real, so
// each test can look at what the container would see, and the target is
// checked byte for byte before and after.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  checkRequest,
  DEFAULT_LIMITS,
  dockerRunArgs,
  RESULTS_DIR,
  runInSandbox,
  SandboxError,
  type Spawner,
  spawnProgram,
} from "./sandbox.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out.sort();
}

/** A target with one commit, a patch that changes it, and uncommitted work that must not reach the copy. */
function makeTarget() {
  const root = mkdtempSync(path.join(tmpdir(), "devcrew-sandbox-test-"));
  const repo = path.join(root, "target");
  const scratch = path.join(root, "scratch");
  mkdirSync(repo);
  mkdirSync(scratch);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "a.js"), "module.exports = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeFileSync(path.join(repo, "a.js"), "module.exports = 2;\n");
  const patch = git(repo, "diff", "--no-color");
  writeFileSync(path.join(repo, "a.js"), "uncommitted\n");
  writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
  return { root, repo, scratch, base, patch };
}

interface Fake {
  calls: string[][];
  spawner: Spawner;
}

/** A fake docker; anything else (tar) runs for real. `run` sees the mounted copy. */
function fakeDocker(options: {
  version?: number;
  inspect?: number;
  run?: (copyDir: string, write: (text: string) => void) => Promise<number | null> | number | null;
}): Fake {
  const calls: string[][] = [];
  const spawner: Spawner = (program, args, opts) => {
    if (program !== "docker") return spawnProgram(program, args, opts);
    calls.push(args);
    const write = (text: string) => opts.onOutput?.(Buffer.from(text));
    if (args[0] === "version") return { done: Promise.resolve(options.version ?? 0), kill: () => {} };
    if (args[0] === "image") return { done: Promise.resolve(options.inspect ?? 0), kill: () => {} };
    if (args[0] === "kill") return { done: Promise.resolve(0), kill: () => {} };
    let killed: (code: number | null) => void = () => {};
    const killedP = new Promise<number | null>((resolve) => (killed = resolve));
    const volume = args[args.indexOf("--volume") + 1]!;
    const copyDir = volume.slice(0, volume.lastIndexOf(":/work"));
    const done = Promise.race([Promise.resolve(options.run ? options.run(copyDir, write) : 0), killedP]);
    return { done, kill: () => killed(null) };
  };
  return { calls, spawner };
}

const request = (t: ReturnType<typeof makeTarget>, over: Record<string, unknown> = {}) => ({
  repoRoot: t.repo,
  commit: t.base,
  image: "devcrew-test/shop",
  command: ["node", "--test"],
  scratchRoot: t.scratch,
  ...over,
});

test("only an allowed program and an allowed image are run", () => {
  for (const command of [["bash", "-c", "x"], ["sh"], ["curl", "x"], [""], [], ["../node"], ["node; rm"]]) {
    assert.throws(() => checkRequest({ image: "devcrew-test/shop", command }), SandboxError, JSON.stringify(command));
  }
  for (const image of ["ubuntu", "evil.example/devcrew-test/x", "devcrew-test/../x", "node:24;rm", "mcr.microsoft.com/dotnet/runtime:10.0"]) {
    assert.throws(() => checkRequest({ image, command: ["node"] }), SandboxError, image);
  }
  for (const image of ["devcrew-test/yemeni-breeze", "devcrew-test/shop:2026-11", "mcr.microsoft.com/dotnet/sdk:10.0", "node:24-slim"]) {
    checkRequest({ image, command: ["dotnet", "test"] });
  }
});

test("the container gets no network, no secret, no root and every limit", () => {
  const args = dockerRunArgs("devcrew-test/shop", ["node", "--test"], "/tmp/devcrew-sandbox-x", "box", DEFAULT_LIMITS);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value("--network"), "none");
  assert.equal(value("--pull"), "never");
  assert.equal(value("--user"), "1000:1000");
  assert.equal(value("--cap-drop"), "ALL");
  assert.equal(value("--security-opt"), "no-new-privileges");
  assert.equal(value("--memory"), "2048m");
  assert.equal(value("--memory-swap"), "2048m", "no swap beyond the memory limit");
  assert.equal(value("--cpus"), "2");
  assert.equal(value("--pids-limit"), "512");
  assert.equal(value("--volume"), "/tmp/devcrew-sandbox-x:/work", "only the throwaway copy is mounted");
  assert.ok(args.includes("--read-only") && args.includes("--rm"));
  // Only fixed, harmless env: nothing from DevCrew's own environment, and no --env-file.
  const env = args.flatMap((a, i) => (a === "--env" ? [args[i + 1]!] : []));
  assert.deepEqual(env.map((e) => e.split("=")[0]), ["HOME", "DOTNET_CLI_HOME", "DOTNET_CLI_TELEMETRY_OPTOUT", "DOTNET_NOLOGO", "npm_config_cache", "CI"]);
  assert.ok(!args.some((a) => /env-file|ANTHROPIC|DATABASE|TOKEN|KEY/i.test(a)));
  assert.deepEqual(args.slice(-3), ["devcrew-test/shop", "node", "--test"]);
});

test("the proposal's copy is the commit plus the patch; reports come back; the target and every copy are left as they were", async () => {
  const t = makeTarget();
  try {
    const before = snapshot(t.repo);
    let seen: Record<string, string> = {};
    const fake = fakeDocker({
      run: (copyDir, write) => {
        assert.ok(existsSync(path.join(copyDir, RESULTS_DIR)), "the reports folder is there for the command to write into");
        seen = Object.fromEntries(readdirSync(copyDir).filter((f) => f !== RESULTS_DIR).map((f) => [f, readFileSync(path.join(copyDir, f), "utf8")]));
        writeFileSync(path.join(copyDir, RESULTS_DIR, "r.xml"), "<testsuites tests=\"1\" failures=\"0\"/>");
        write("ok 1 - a\n");
        return 0;
      },
    });
    const result = await runInSandbox(request(t, { patch: t.patch }), { spawner: fake.spawner });
    assert.deepEqual(seen, { "a.js": "module.exports = 2;\n" }, "the patched commit: no uncommitted work, no .env, no .git");
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outputTail, "ok 1 - a\n");
    assert.deepEqual(result.reports, { "r.xml": "<testsuites tests=\"1\" failures=\"0\"/>" });
    assert.deepEqual(snapshot(t.repo), before, "the target, .git included, is unchanged");
    assert.deepEqual(readdirSync(t.scratch), [], "every copy and scratch repository is removed");
    assert.deepEqual(fake.calls.map((c) => c[0]), ["version", "image", "run"]);

    // The base run: the commit alone.
    const base = fakeDocker({ run: (copyDir) => (readFileSync(path.join(copyDir, "a.js"), "utf8") === "module.exports = 1;\n" ? 1 : 99) });
    const red = await runInSandbox(request(t), { spawner: base.spawner });
    assert.deepEqual([red.exitCode, red.passed], [1, false]);
    assert.deepEqual(readdirSync(t.scratch), []);
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("the copy keeps the commit's line endings whatever this computer's git settings say", async () => {
  // A Windows install of git sets core.autocrlf=true for the whole machine, and the copy
  // came out with CRLF. Git reads these variables as machine settings, so this fails on
  // any computer if the copy stops pinning its own.
  const machine = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "true" };
  const saved = Object.fromEntries(Object.keys(machine).map((k) => [k, process.env[k]]));
  const t = makeTarget();
  Object.assign(process.env, machine);
  try {
    for (const [over, expected] of [[{}, "module.exports = 1;\n"], [{ patch: t.patch }, "module.exports = 2;\n"]] as const) {
      let seen = "";
      const fake = fakeDocker({ run: (copyDir) => ((seen = readFileSync(path.join(copyDir, "a.js"), "utf8")), 0) });
      await runInSandbox(request(t, over), { spawner: fake.spawner });
      assert.equal(seen, expected, `${"patch" in over ? "patched" : "base"} copy, byte for byte`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("Docker missing, or the image missing, is refused before any copy is made", async () => {
  const t = makeTarget();
  try {
    await assert.rejects(runInSandbox(request(t), { spawner: fakeDocker({ version: 1 }).spawner }), /Docker is not available/);
    await assert.rejects(runInSandbox(request(t), { spawner: fakeDocker({ inspect: 1 }).spawner }), /not on this computer.*docker build -t devcrew-test\/shop/);
    await assert.rejects(
      runInSandbox(request(t, { image: "node:24-slim" }), { spawner: fakeDocker({ inspect: 1 }).spawner }),
      /DevCrew never pulls images; run: docker pull node:24-slim/,
    );
    await assert.rejects(runInSandbox(request(t, { command: ["bash"] }), { spawner: fakeDocker({}).spawner }), /must start with one of/);
    assert.deepEqual(readdirSync(t.scratch), []);
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("each limit stops the run: time, output, memory, and the size of the copy", async () => {
  const t = makeTarget();
  try {
    // Time: the container never ends by itself; it is killed by name.
    const slow = fakeDocker({ run: () => new Promise<number | null>(() => {}) });
    const timed = await runInSandbox(request(t, { limits: { timeoutS: 0.2 } }), { spawner: slow.spawner });
    assert.deepEqual([timed.timedOut, timed.exitCode, timed.passed], [true, null, false]);
    const name = slow.calls.find((c) => c[0] === "run")![3];
    assert.deepEqual(slow.calls.at(-1), ["kill", name], "the container itself is killed, not only the client");

    // Output: past the most allowed, the run is stopped and only the tail is kept.
    const loud = fakeDocker({
      run: (_dir, write) => {
        for (let i = 0; i < 50; i++) write(`line ${i}\n`.padEnd(100, "x"));
        return new Promise<number | null>(() => {});
      },
    });
    const noisy = await runInSandbox(request(t, { limits: { outputMaxBytes: 2000, outputKeepBytes: 300 } }), { spawner: loud.spawner });
    assert.deepEqual([noisy.outputTooLarge, noisy.exitCode, noisy.passed], [true, null, false]);
    assert.ok(noisy.outputTail.length <= 300 && noisy.outputTail.endsWith("x"), "only the tail is kept");

    // Memory: docker reports a kill as 137.
    const oom = await runInSandbox(request(t), { spawner: fakeDocker({ run: () => 137 }).spawner });
    assert.deepEqual([oom.killed, oom.passed], [true, false]);

    // The copy: refused above its size, before the container starts.
    const big = fakeDocker({});
    await assert.rejects(runInSandbox(request(t, { limits: { copyMaxBytes: 10 } }), { spawner: big.spawner }), /larger than/);
    assert.ok(!big.calls.some((c) => c[0] === "run"));
    assert.deepEqual(readdirSync(t.scratch), []);
    assert.ok(!existsSync(path.join(t.repo, RESULTS_DIR)));
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("a test box's own run script is a command on its own, and only in a devcrew-test/ image (v5, decision D14)", () => {
  checkRequest({ image: "devcrew-test/shop-dotnet-shop.tests:0123456789abcdef", command: ["/devcrew/run-tests"] });
  assert.throws(() => checkRequest({ image: "node:22", command: ["/devcrew/run-tests"] }), /must start with one of/);
  assert.throws(() => checkRequest({ image: "devcrew-test/shop", command: ["/devcrew/run-tests", "--evil"] }), /must start with one of/);
  assert.throws(() => checkRequest({ image: "devcrew-test/shop", command: ["/devcrew/other"] }), /must start with one of/);
});
