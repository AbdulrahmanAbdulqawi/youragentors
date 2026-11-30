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
  BOX_RUN_SCRIPT,
  checkRequest,
  DATABASE_MEMORY_MB,
  DOCKER_HEADROOM_MB,
  DEFAULT_LIMITS,
  databaseRunArgs,
  dockerRunArgs,
  RESULTS_DIR,
  removeLeftoverSandboxes,
  reserveMemory,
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
  /** How many times the throwaway database says "not ready yet" before it is ready. */
  notReady?: number;
  /** The exit code of docker volume inspect: 0, the packages volume is there. */
  volume?: number;
  /** What docker info says Docker's memory is, in bytes (none: it cannot be read). */
  memTotal?: string;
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
    if (args[0] === "info") {
      write(options.memTotal ?? "");
      return { done: Promise.resolve(0), kill: () => {} };
    }
    if (args[0] === "volume") return { done: Promise.resolve(options.volume ?? 0), kill: () => {} };
    if (args[0] === "rm" || args[0] === "logs" || (args[0] === "run" && args[1] === "-d")) return { done: Promise.resolve(0), kill: () => {} };
    if (args[0] === "exec") return { done: Promise.resolve((options.notReady = (options.notReady ?? 0) - 1) >= 0 ? 2 : 0), kill: () => {} };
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
    assert.deepEqual(fake.calls.map((c) => c[0]), ["version", "image", "info", "run"]);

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

test("a box's run script is handed to it for the run, read-only and beside the copy, and only to a DevCrew box", async () => {
  // Asked for by Abdulrahman, 2026-11-22: a change to how tests run must not rebuild every box.
  const args = dockerRunArgs("devcrew-test/shop", [BOX_RUN_SCRIPT], "/tmp/devcrew-sandbox-x", "box", DEFAULT_LIMITS, { scriptDir: "/tmp/devcrew-sandbox-script-y" });
  const at = args.indexOf("/tmp/devcrew-sandbox-script-y:/devcrew:ro");
  assert.ok(at > 0 && args[at - 1] === "--volume", "mounted read-only at /devcrew");
  assert.deepEqual(args.slice(-3), ["devcrew-test/shop", "/bin/sh", BOX_RUN_SCRIPT], "run by sh: its file mode does not matter");
  assert.ok(args.includes("--network") && args[args.indexOf("--network") + 1] === "none", "still no network");
  assert.deepEqual(dockerRunArgs("devcrew-test/shop", ["node", "--test"], "/tmp/x", "box", DEFAULT_LIMITS).slice(-3), ["devcrew-test/shop", "node", "--test"], "no script: as before");
  for (const bad of [
    { image: "node:22", command: ["node", "--test"] },
    { image: "devcrew-test/shop", command: ["node", "--test"] },
  ]) {
    await assert.rejects(runInSandbox({ repoRoot: "/nope", commit: "abc", ...bad, script: "echo hi" }), /only handed to a DevCrew test box/);
  }
});

const DB = { image: "devcrew-test/service-postgres:16", user: "postgres", password: "sample-pass", database: "reelhub_test" };

test("the throwaway database has no network of its own, keeps nothing and gets only what Postgres needs (v5, E4)", () => {
  const args = databaseRunArgs("box-db", DB);
  assert.deepEqual(args.slice(0, 4), ["run", "-d", "--name", "box-db"]);
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(args.includes("--pull") && args[args.indexOf("--pull") + 1] === "never", "only the image DevCrew built");
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(args.some((a) => a.startsWith("/var/lib/postgresql/data:")) && args[args.indexOf("/var/lib/postgresql/data:rw,size=1g") - 1] === "--tmpfs", "data in memory");
  assert.ok(args.includes("POSTGRES_PASSWORD=sample-pass") && args.includes("POSTGRES_DB=reelhub_test"), "set up as the tests expect");
  assert.ok(!args.some((a) => /ANTHROPIC|GITHUB|DEVCREW/.test(a)), "no DevCrew env");
});

test("the tests share only the database's localhost; without a database they have no network at all", () => {
  const withDb = dockerRunArgs("devcrew-test/shop", ["node", "--test"], "/tmp/x", "box", DEFAULT_LIMITS, { databaseContainer: "box-db" });
  assert.equal(withDb[withDb.indexOf("--network") + 1], "container:box-db");
  assert.equal(withDb.filter((a) => a === "--network").length, 1);
  const without = dockerRunArgs("devcrew-test/shop", ["node", "--test"], "/tmp/x", "box", DEFAULT_LIMITS);
  assert.equal(without[without.indexOf("--network") + 1], "none");
});

test("a database run: started and ready before the tests, removed after them, and only DevCrew's own image with plain values", async () => {
  const t = makeTarget();
  try {
    const fake = fakeDocker({ notReady: 2, run: () => 0 });
    const result = await runInSandbox(request(t, { database: DB }), { spawner: fake.spawner });
    assert.equal(result.passed, true);
    const kinds = fake.calls.map((c) => (c[0] === "run" && c[1] === "-d" ? "run-db" : c[0]));
    assert.deepEqual(kinds, ["version", "image", "info", "run-db", "exec", "exec", "exec", "run", "rm"], "waits until ready, then tests, then removes it");
    const dbName = fake.calls[3]![3]!;
    const testRun = fake.calls[7]!;
    assert.equal(testRun[testRun.indexOf("--network") + 1], `container:${dbName}`);
    assert.deepEqual(fake.calls[8], ["rm", "-f", dbName]);
    assert.deepEqual(readdirSync(t.scratch), []);

    // Removed even when the tests fail to start.
    const failing = fakeDocker({ run: () => { throw new Error("boom"); } });
    await assert.rejects(runInSandbox(request(t, { database: DB }), { spawner: failing.spawner }));
    assert.deepEqual(failing.calls.at(-1)!.slice(0, 2), ["rm", "-f"]);

    for (const bad of [{ ...DB, image: "postgres:16" }, { ...DB, password: "a b" }, { ...DB, database: "x;rm -rf /" }]) {
      const none = fakeDocker({});
      await assert.rejects(runInSandbox(request(t, { database: bad }), { spawner: none.spawner }), SandboxError);
      assert.deepEqual(none.calls, [], "refused before Docker is touched");
    }
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("a Node box's packages sit at the project's own node_modules, read-only, and only DevCrew's own volume at a plain folder", async () => {
  // ReelHub's tsconfig.json names "node_modules/@types" itself; with the packages only at /node_modules no spec compiled (2026-11-22).
  const packages = { volume: "devcrew-pkgs-reelhub-node-reelhub.client-79705c9311af8231", dir: "reelhub.client" };
  const args = dockerRunArgs("devcrew-test/shop", [BOX_RUN_SCRIPT], "/tmp/x", "box", DEFAULT_LIMITS, { scriptDir: "/tmp/s", packages });
  assert.equal(args[args.indexOf("--mount") + 1], `type=volume,src=${packages.volume},dst=/work/reelhub.client/node_modules,readonly`);
  const top = dockerRunArgs("devcrew-test/shop", [BOX_RUN_SCRIPT], "/tmp/x", "box", DEFAULT_LIMITS, { packages: { ...packages, dir: "." } });
  assert.match(top[top.indexOf("--mount") + 1]!, /,dst=\/work\/node_modules,readonly$/);
  assert.ok(!dockerRunArgs("devcrew-test/shop", ["node"], "/tmp/x", "box", DEFAULT_LIMITS).includes("--mount"), "none without packages");

  const t = makeTarget();
  try {
    const fake = fakeDocker({ run: () => 0 });
    assert.equal((await runInSandbox(request(t, { packages }), { spawner: fake.spawner })).passed, true);
    assert.deepEqual(fake.calls.find((c) => c[0] === "volume"), ["volume", "inspect", "--format", "{{.Name}}", packages.volume]);
    const missing = fakeDocker({ volume: 1 });
    await assert.rejects(runInSandbox(request(t, { packages }), { spawner: missing.spawner }), /packages of this test box are not in place/);
    for (const bad of [
      { packages: { ...packages, volume: "my-volume" } },
      { packages: { ...packages, dir: "../etc" } },
      { packages: { ...packages, dir: "a/../../b" } },
      { packages: { ...packages, dir: "/abs" } },
      { packages, image: "node:22" },
    ]) {
      const none = fakeDocker({});
      await assert.rejects(runInSandbox(request(t, bad), { spawner: none.spawner }), SandboxError);
      assert.deepEqual(none.calls, [], "refused before Docker is touched");
    }
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("test runs share Docker's memory: a run waits until what it needs is free, first come first served", async () => {
  // 8 GB Docker: 8192 - 3072 headroom = 5120 MB for test runs. A .NET run with its database takes 2048 + 768.
  const fake = fakeDocker({ memTotal: String(8192 * 1024 * 1024) });
  const order: string[] = [];
  const net = 2048 + DATABASE_MEMORY_MB;
  const a = await reserveMemory(fake.spawner, net);
  order.push("a");
  const b = reserveMemory(fake.spawner, net).then((give) => (order.push("b"), give));
  const c = reserveMemory(fake.spawner, 1024).then((give) => (order.push("c"), give));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["a"], "the second database run does not fit beside the first; the small one waits its turn behind it");
  a();
  const giveB = await b;
  const giveC = await c;
  assert.deepEqual(order, ["a", "b", "c"], "then both fit: 2816 + 1024 <= 5120");
  a();
  giveB();
  giveC();
  assert.equal(DOCKER_HEADROOM_MB, 3072);

  // Docker's memory cannot be read: one run at a time, and a run alone always starts.
  const unknown = fakeDocker({});
  const one = await reserveMemory(unknown.spawner, 100);
  let second = false;
  const two = reserveMemory(unknown.spawner, 100).then((give) => ((second = true), give));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(second, false);
  one();
  (await two)();
  assert.equal(second, true);
  const big = await reserveMemory(fake.spawner, 999_999);
  big();
  assert.equal(fake.calls.filter((c) => c[0] === "info").length, 1, "Docker's memory is read once");

  // A Docker of its own with a memory cap reports the whole server's memory: the set total wins, and Docker is not asked.
  const capped = fakeDocker({ memTotal: String(64 * 1024 * 1024 * 1024) });
  const first = await reserveMemory(capped.spawner, net, 5120);
  let fits = false;
  const beside = reserveMemory(capped.spawner, net, 5120).then((give) => ((fits = true), give));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fits, false, "two database runs do not fit in 5120 MB, however much the server has");
  first();
  (await beside)();
  assert.equal(capped.calls.filter((c) => c[0] === "info").length, 0);
});

test("the tests' output reaches whoever watches, as text, after they are told the tests started", async () => {
  const t = makeTarget();
  try {
    const seen: string[] = [];
    // Two lines, in order, after the start.
    const plainFake = fakeDocker({ run: (_copy, write) => (write("Executed 1 of 2\n"), write("Executed 2 of 2\n"), 0) });
    const result = await runInSandbox(request(t, { onStart: () => seen.push("start"), onOutput: (text: string) => seen.push(text) }), { spawner: plainFake.spawner });
    assert.equal(result.passed, true);
    assert.deepEqual(seen, ["start", "Executed 1 of 2\n", "Executed 2 of 2\n"]);
    assert.equal(result.outputTail, "Executed 1 of 2\nExecuted 2 of 2\n", "what DevCrew keeps is unchanged");
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("test containers a cut-off run left behind are removed when the screen starts; with none, or no Docker, nothing is done", async () => {
  const calls: string[][] = [];
  // docker ps lists `listed`; null: Docker is not there at all.
  const docker = (listed: string | null): Spawner => (_program, args, opts) => {
    calls.push(args);
    if (args[0] === "ps") {
      if (listed === null) return { done: Promise.reject(new Error("spawn docker ENOENT")), kill: () => {} };
      opts.onOutput?.(Buffer.from(listed));
    }
    return { done: Promise.resolve(0), kill: () => {} };
  };
  // A run and its database, left by the run the restart cut off (2026-11-22).
  const left = await removeLeftoverSandboxes(docker("devcrew-sandbox-he6wde-1795388207981\ndevcrew-sandbox-he6wde-1795388207981-db\n"));
  assert.deepEqual(left, ["devcrew-sandbox-he6wde-1795388207981", "devcrew-sandbox-he6wde-1795388207981-db"]);
  assert.deepEqual(calls[0]!.slice(0, 4), ["ps", "-a", "--filter", "name=^devcrew-sandbox-"], "only DevCrew's own test containers");
  assert.deepEqual(calls.at(-1), ["rm", "-f", "devcrew-sandbox-he6wde-1795388207981", "devcrew-sandbox-he6wde-1795388207981-db"]);
  calls.length = 0;
  assert.deepEqual(await removeLeftoverSandboxes(docker("")), []);
  assert.equal(calls.length, 1, "nothing to remove: nothing removed");
  assert.deepEqual(await removeLeftoverSandboxes(docker(null)), [], "no Docker: nothing thrown");
});
