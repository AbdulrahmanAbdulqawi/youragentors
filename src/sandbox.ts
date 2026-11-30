// The test sandbox (v3, decision D1): runs a target's own test command in
// Docker, on a throwaway copy of a commit (and optionally a patch on top),
// with no network, no env from DevCrew, no root and hard limits.
//
// The target folder is never mounted and never written: the copy is made
// from git objects (`git archive`), in a new folder under the system temp
// folder, and removed afterwards. DevCrew never pulls or builds images; an
// image that is not on this computer is refused with the command to get it.
// See "Sandbox design" in PROGRESS.md.

import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withPatchCommit } from "./proposal.ts";

/** Every copy is a folder with this prefix under the system temp folder. */
export const SANDBOX_PREFIX = "devcrew-sandbox-";

/** The first word of a test command must be one of these (decision D1). */
export const ALLOWED_PROGRAMS = ["dotnet", "npm", "node", "npx", "pnpm", "yarn", "pytest", "python", "go", "cargo", "mvn", "gradle"];

/** Images DevCrew may run: one Abdulrahman prepared (devcrew-test/...), or an official base image. */
const ALLOWED_IMAGES = [/^devcrew-test\/[a-z0-9._-]+(:[A-Za-z0-9._-]+)?$/, /^mcr\.microsoft\.com\/dotnet\/sdk(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/, /^mcr\.microsoft\.com\/devcontainers\/javascript-node(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/, /^(node|python)(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/];

/** Where a test command may write JUnit or TRX reports, read back after the run. */
export const RESULTS_DIR = ".devcrew-results";

export interface SandboxLimits {
  timeoutS: number;
  cpus: number;
  memoryMb: number;
  /** Most processes inside the container. */
  pids: number;
  /** Bytes of output kept (its tail) and the most read before the run is stopped. */
  outputKeepBytes: number;
  outputMaxBytes: number;
  /** The copy is refused above this size, before Docker starts. */
  copyMaxBytes: number;
  /**
   * The memory all test runs may use at once. Unset: Docker's total less the headroom. Set where Docker reports more
   * than it may use: a Docker of its own inside a container with a memory cap still reports the whole server's.
   */
  totalMemoryMb?: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  timeoutS: 600,
  cpus: 2,
  memoryMb: 2048,
  pids: 512,
  outputKeepBytes: 64 * 1024,
  outputMaxBytes: 4 * 1024 * 1024,
  copyMaxBytes: 500 * 1024 * 1024,
};

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxRequest {
  /** The target repository; only read (git archive, through objects). */
  repoRoot: string;
  /** The commit to copy. */
  commit: string;
  /** A patch (change.patch) to put on top of the commit, or none for the base run. */
  patch?: string;
  image: string;
  /** The test command as an argument list, no shell. */
  command: string[];
  /**
   * A test box's run script (DevCrew's own text, from its recipe): put at /devcrew/run-tests for this run only,
   * read-only, so the box itself never holds it and a change to it never rebuilds a box. Only with the command
   * [BOX_RUN_SCRIPT] in a devcrew-test/ image.
   */
  script?: string;
  /** A throwaway Postgres the tests expect on localhost (v5, E4): started before the run, removed after it. */
  database?: DatabaseRequest;
  /** A Node box's packages, put where the project expects them: DevCrew's read-only volume, filled when the box was built. */
  packages?: PackagesMount;
  limits?: Partial<SandboxLimits>;
  /** Told when the tests themselves start: after any wait for memory and the database's start. For the screen. */
  onStart?: () => void;
  /** Given the command's output as it comes, as text: for the screen. Untrusted: shown as text, never given to a model. */
  onOutput?: (text: string) => void;
  /** Where copies are made; the system temp folder unless a test gives its own. */
  scratchRoot?: string;
}

export interface SandboxResult {
  /** The command's exit code; null when it was killed for time or output. */
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  outputTooLarge: boolean;
  /** Exit 137 that was not our own kill: most often the memory limit. */
  killed: boolean;
  /** The last outputKeepBytes of stdout and stderr together. */
  outputTail: string;
  outputBytes: number;
  durationMs: number;
  /** Report files the command wrote to .devcrew-results/, by name, each cut to 1 MB. */
  reports: Record<string, string>;
}

/** Runs a program with no shell; tests replace it to fake Docker. */
export interface ProcessHandle {
  /** Resolves with the exit code (null when killed by a signal). */
  done: Promise<number | null>;
  kill: () => void;
}
export type Spawner = (program: string, args: string[], options: { onOutput?: (chunk: Buffer) => void; stdin?: NodeJS.ReadableStream }) => ProcessHandle;

export const spawnProgram: Spawner = (program, args, options) => {
  const child = spawn(program, args, { stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
  if (options.stdin && child.stdin) options.stdin.pipe(child.stdin);
  child.stdout?.on("data", (chunk: Buffer) => options.onOutput?.(chunk));
  child.stderr?.on("data", (chunk: Buffer) => options.onOutput?.(chunk));
  const done = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
  return { done, kill: () => child.kill("SIGKILL") };
};

/**
 * Removes test containers left running by a run that was cut off (2026-11-22): every container named like DevCrew's
 * own (SANDBOX_PREFIX), a test run or its database. Called when the screen starts, before it runs anything; a run of
 * another DevCrew process at that very moment (one started from the command line) would be stopped too. Returns their
 * names; with Docker missing there is nothing to remove, and nothing is thrown.
 */
export async function removeLeftoverSandboxes(spawner: Spawner = spawnProgram): Promise<string[]> {
  let names: string[];
  try {
    const listed = await capture(spawner, "docker", ["ps", "-a", "--filter", `name=^${SANDBOX_PREFIX}`, "--format", "{{.Names}}"]);
    names = listed.split(/\s+/).filter((name) => name.startsWith(SANDBOX_PREFIX));
  } catch {
    return [];
  }
  if (names.length > 0) await capture(spawner, "docker", ["rm", "-f", ...names]).catch(() => undefined);
  return names;
}

/** Runs a program to the end and returns its output, or throws with it. */
async function capture(spawner: Spawner, program: string, args: string[]): Promise<string> {
  const chunks: Buffer[] = [];
  const handle = spawner(program, args, { onOutput: (c) => chunks.push(c) });
  let code: number | null;
  try {
    code = await handle.done;
  } catch (error) {
    throw new SandboxError(`${program} could not be started: ${(error as Error).message}`);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (code !== 0) throw new SandboxError(`${program} ${args[0]} failed (${code}): ${text.slice(-400)}`);
  return text;
}

/**
 * The run script a test box DevCrew built holds (v5, decision D14): DevCrew's own text, from its
 * recipe for the suite. It is a command on its own, and only in a devcrew-test/ image.
 */
export const BOX_RUN_SCRIPT = "/devcrew/run-tests";

/** Refusals that need no Docker: the command and the image. */
export function checkRequest(request: Pick<SandboxRequest, "image" | "command">): void {
  const [program] = request.command;
  const boxScript = request.command.length === 1 && program === BOX_RUN_SCRIPT && request.image.startsWith("devcrew-test/");
  if (!boxScript && (!program || !ALLOWED_PROGRAMS.includes(program))) {
    throw new SandboxError(
      `The test command must start with one of ${ALLOWED_PROGRAMS.join(", ")}; got "${program ?? ""}". It is set per project by a person, never read from the repository.`,
    );
  }
  if (!ALLOWED_IMAGES.some((pattern) => pattern.test(request.image))) {
    throw new SandboxError(
      `The image "${request.image}" is not allowed. Use one you prepared (devcrew-test/<name>) or an official .NET, Node or Python image.`,
    );
  }
}

/**
 * The docker run arguments: every isolation setting of the design, and no
 * env from DevCrew. HOME and the .NET and npm cache folders point at /tmp,
 * because the root file system is read-only and the user is not root.
 */
export function dockerRunArgs(
  image: string,
  command: string[],
  copyDir: string,
  name: string,
  limits: SandboxLimits,
  extras: { scriptDir?: string; databaseContainer?: string; packages?: PackagesMount } = {},
): string[] {
  const { scriptDir, databaseContainer, packages } = extras;
  return [
    "run", "--rm", "--name", name, "--pull", "never",
    // With a throwaway database (v5, E4), the tests share its network: only its localhost, since it has no network
    // of its own. Otherwise no network at all.
    ...(databaseContainer ? ["--network", `container:${databaseContainer}`] : ["--network", "none"]),
    "--read-only", "--tmpfs", "/tmp:rw,exec,size=1g",
    "--user", "1000:1000",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", String(limits.pids),
    "--cpus", String(limits.cpus),
    "--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`,
    "--env", "HOME=/tmp", "--env", "DOTNET_CLI_HOME=/tmp", "--env", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "--env", "DOTNET_NOLOGO=1",
    "--env", "npm_config_cache=/tmp/npm-cache", "--env", "CI=true",
    "--volume", `${copyDir}:/work`, "--workdir", "/work",
    // A box's run script, read-only, at the place the command names; run by sh, so its file mode does not matter.
    ...(scriptDir ? ["--volume", `${scriptDir}:/devcrew:ro`] : []),
    // The box's packages at <project>/node_modules, read-only: a project may name that folder itself (ReelHub's
    // tsconfig.json does, for its types). Only an empty folder for the mount is left in the copy.
    ...(packages ? ["--mount", `type=volume,src=${packages.volume},dst=${path.posix.join("/work", packages.dir, "node_modules")},readonly`] : []),
    image, ...(scriptDir ? ["/bin/sh", BOX_RUN_SCRIPT] : command),
  ];
}

/** The memory a throwaway database may use (v5, E4). */
export const DATABASE_MEMORY_MB = 768;
/** Docker's memory left for everything but test runs: DevCrew's own database, Langfuse, Docker itself. */
export const DOCKER_HEADROOM_MB = 3072;

/** Test runs share Docker's memory: what is taken now, and the runs waiting their turn, first come first served. */
const memory = { inUse: 0, waiting: [] as { mb: number; go: () => void }[] };
/** Docker's memory for test runs, read once per spawner (each fake Docker in the tests has its own). */
const budgets = new WeakMap<Spawner, Promise<number>>();

/**
 * Docker's total memory minus the headroom. When it cannot be read, 0: runs then go one at a time, which is
 * slower but never starves them (found 2026-11-22: ReelHub's .NET suite took 4 minutes alone, and timed out
 * at 10 when the base and the change ran side by side, each with its database, in 8 GB).
 */
function memoryBudget(spawner: Spawner, totalMb?: number): Promise<number> {
  if (totalMb !== undefined) return Promise.resolve(totalMb);
  let budget = budgets.get(spawner);
  if (!budget) {
    budget = capture(spawner, "docker", ["info", "--format", "{{.MemTotal}}"]).then(
      (text) => (/^\d+$/.test(text) ? Math.max(0, Math.floor(Number(text) / 1024 / 1024) - DOCKER_HEADROOM_MB) : 0),
      () => 0,
    );
    budgets.set(spawner, budget);
  }
  return budget;
}

/**
 * Waits until `mb` of Docker's memory is free for a test run, then takes it; the returned function gives it back.
 * A run always starts when no other is running, even if it needs more than the budget. `totalMb`, when set, is the
 * budget instead of what Docker reports (SandboxLimits.totalMemoryMb).
 */
export async function reserveMemory(spawner: Spawner, mb: number, totalMb?: number): Promise<() => void> {
  const budget = await memoryBudget(spawner, totalMb);
  const fits = () => memory.inUse === 0 || memory.inUse + mb <= budget;
  if (memory.waiting.length > 0 || !fits()) {
    // The run that gives its memory back takes this run's share for it, then lets it go.
    await new Promise<void>((resolve) => memory.waiting.push({ mb, go: resolve }));
  } else {
    memory.inUse += mb;
  }
  let given = false;
  return () => {
    if (given) return;
    given = true;
    memory.inUse -= mb;
    // Starts the waiting runs in order, as long as the next one fits.
    while (memory.waiting.length > 0) {
      const next = memory.waiting[0]!;
      if (!(memory.inUse === 0 || memory.inUse + next.mb <= budget)) break;
      memory.waiting.shift();
      memory.inUse += next.mb;
      next.go();
    }
  };
}

/** A throwaway database's image: one DevCrew made from the official Postgres image when the box was built (E4). */
const DATABASE_IMAGE = /^devcrew-test\/service-postgres:\d{1,2}$/;
/** A user, password or database name passed to the throwaway database: plain characters only. */
const DATABASE_VALUE = /^[A-Za-z0-9_.@-]{1,63}$/;

/** A Node box's packages for a run: DevCrew's volume, and the project's folder in the copy ("." for the top). */
export interface PackagesMount {
  volume: string;
  dir: string;
}
/** The packages volume of a box DevCrew built (src/test-boxes.ts packagesVolume). */
const PACKAGES_VOLUME = /^devcrew-pkgs-[a-z0-9][a-z0-9_.-]{0,200}$/;
/** A folder inside the copy: "." or plain names joined by "/", none of them "." or "..". */
const isCopyDir = (dir: string): boolean =>
  dir === "." || (dir.length <= 400 && dir.split("/").every((part) => /^[A-Za-z0-9_.@-]+$/.test(part) && part !== "." && part !== ".."));

/** A throwaway Postgres beside a test run (v5, E4), set up as the tests' own connection string expects. */
export interface DatabaseRequest {
  image: string;
  user: string;
  password: string;
  database: string;
}

/**
 * The docker run arguments of a throwaway Postgres: no network (the tests reach it on the localhost they share with
 * it), no DevCrew env, its data in memory, limits, only the capabilities Postgres' own start-up needs to hand its
 * files to the postgres user, and fsync off (nothing is kept). Removed after the run.
 */
export function databaseRunArgs(name: string, db: DatabaseRequest): string[] {
  return [
    "run", "-d", "--name", name, "--pull", "never",
    "--network", "none",
    "--memory", `${DATABASE_MEMORY_MB}m`, "--memory-swap", `${DATABASE_MEMORY_MB}m`, "--cpus", "2", "--pids-limit", "256",
    "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE",
    "--security-opt", "no-new-privileges",
    "--tmpfs", "/var/lib/postgresql/data:rw,size=1g", "--tmpfs", "/var/run/postgresql:rw",
    "--env", `POSTGRES_USER=${db.user}`, "--env", `POSTGRES_PASSWORD=${db.password}`, "--env", `POSTGRES_DB=${db.database}`,
    db.image, "-c", "fsync=off", "-c", "full_page_writes=off",
  ];
}

/** Refuses a database request that is not exactly what DevCrew sets up: its own image and plain values. */
function checkDatabase(db: DatabaseRequest): void {
  if (!DATABASE_IMAGE.test(db.image)) throw new SandboxError(`"${db.image}" is not a throwaway database image DevCrew made.`);
  for (const value of [db.user, db.password, db.database]) {
    if (!DATABASE_VALUE.test(value)) throw new SandboxError("A throwaway database's user, password and name may only use letters, digits and . _ @ -.");
  }
}

/** Waits until the throwaway database accepts connections over TCP, as the tests will connect; at most 60 seconds. */
async function waitForDatabase(spawner: Spawner, name: string, db: DatabaseRequest): Promise<void> {
  const until = Date.now() + 60_000;
  for (;;) {
    const ready = await capture(spawner, "docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", db.user, "-d", db.database]).then(
      () => true,
      () => false,
    );
    if (ready) return;
    if (Date.now() > until) {
      const logs = await capture(spawner, "docker", ["logs", "--tail", "20", name]).catch((e: Error) => e.message);
      throw new SandboxError(`The throwaway database did not start within 60 seconds: ${logs.slice(-600)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Writes `commit` of `repoRoot` (no .git) into `dest`, refusing a copy over `maxBytes`.
 * git archive follows this computer's line-ending settings; a Windows install of git
 * sets core.autocrlf=true for the whole machine, which turned every LF into CRLF and
 * broke shell scripts and text checks in the Linux container. Pinned here, the copy is
 * what the same commit gives on Linux: only the project's own .gitattributes change it.
 */
async function exportTree(spawner: Spawner, repoRoot: string, commit: string, dest: string, maxBytes: number): Promise<void> {
  const archive = spawn(
    "git",
    ["-C", repoRoot, "-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", commit],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let bytes = 0;
  archive.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxBytes) archive.kill("SIGKILL");
  });
  const errors: Buffer[] = [];
  archive.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  const archived = new Promise<number | null>((resolve, reject) => {
    archive.on("error", reject);
    archive.on("close", resolve);
  });
  const untar = spawner("tar", ["-x", "-f", "-", "-C", dest], { stdin: archive.stdout });
  const [code] = await Promise.all([archived, untar.done]);
  if (bytes > maxBytes) throw new SandboxError(`The copy is larger than ${Math.round(maxBytes / 1024 / 1024)} MB, so the tests were not run.`);
  if (code !== 0) throw new SandboxError(`git archive failed: ${Buffer.concat(errors).toString("utf8").trim()}`);
}

/** The container user is not root: everything in the copy is made writable for it. */
async function openUp(dir: string): Promise<void> {
  await chmod(dir, 0o777);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await openUp(full);
    else if (entry.isFile()) await chmod(full, ((await stat(full)).mode & 0o111) !== 0 ? 0o777 : 0o666);
  }
}

async function readReports(copyDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let names: string[];
  try {
    names = await readdir(path.join(copyDir, RESULTS_DIR));
  } catch {
    return out;
  }
  for (const name of names.slice(0, 20)) {
    const file = path.join(copyDir, RESULTS_DIR, name);
    if (!(await stat(file)).isFile()) continue;
    out[name] = (await readFile(file, "utf8")).slice(0, 1024 * 1024);
  }
  return out;
}

/** Checks that Docker answers and the image is on this computer. Never pulls. */
export async function checkDocker(spawner: Spawner, image: string): Promise<void> {
  try {
    await capture(spawner, "docker", ["version", "--format", "{{.Server.Version}}"]);
  } catch (error) {
    throw new SandboxError(`Docker is not available, so the tests cannot be run: ${(error as Error).message}. Start Docker Desktop, or leave this project without a test command.`);
  }
  try {
    await capture(spawner, "docker", ["image", "inspect", "--format", "{{.Id}}", image]);
  } catch {
    throw new SandboxError(
      image.startsWith("devcrew-test/")
        ? `The image ${image} is not on this computer. Build it from the project's test Dockerfile: docker build -t ${image} <folder>`
        : `The image ${image} is not on this computer. DevCrew never pulls images; run: docker pull ${image}`,
    );
  }
}

/** Runs the request's command once, in a fresh copy, and removes the copy afterwards. */
export async function runInSandbox(request: SandboxRequest, deps: { spawner?: Spawner } = {}): Promise<SandboxResult> {
  const spawner = deps.spawner ?? spawnProgram;
  const limits = { ...DEFAULT_LIMITS, ...request.limits };
  checkRequest(request);
  if (request.database) checkDatabase(request.database);
  if (request.packages && !(PACKAGES_VOLUME.test(request.packages.volume) && isCopyDir(request.packages.dir) && request.image.startsWith("devcrew-test/"))) {
    throw new SandboxError("A packages volume is only DevCrew's own, for a DevCrew test box, at a plain folder of the copy.");
  }
  if (request.script !== undefined && !(request.command.length === 1 && request.command[0] === BOX_RUN_SCRIPT && request.image.startsWith("devcrew-test/"))) {
    throw new SandboxError("A run script is only handed to a DevCrew test box (devcrew-test/), as its whole command.");
  }
  await checkDocker(spawner, request.image);
  if (request.packages) {
    await capture(spawner, "docker", ["volume", "inspect", "--format", "{{.Name}}", request.packages.volume]).catch(() => {
      throw new SandboxError("The packages of this test box are not in place. Refresh the project to put them back.");
    });
  }

  const copyDir = await mkdtemp(path.join(request.scratchRoot ?? tmpdir(), SANDBOX_PREFIX));
  // The box's run script lives beside the copy, never inside it: the tests cannot change it, and it is mounted read-only.
  /** The throwaway database's container, once started; always removed at the end. */
  let databaseContainer: string | undefined;
  /** Gives back this run's share of Docker's memory, once it is taken. */
  let release: (() => void) | undefined;
  const scriptDir = request.script === undefined ? undefined : await mkdtemp(path.join(request.scratchRoot ?? tmpdir(), `${SANDBOX_PREFIX}script-`));
  try {
    if (scriptDir) {
      await writeFile(path.join(scriptDir, "run-tests"), request.script!);
      await openUp(scriptDir);
    }
    if (request.patch) {
      await withPatchCommit(request.repoRoot, request.commit, request.patch, "DevCrew sandbox copy", (built) =>
        exportTree(spawner, built.dir, built.commit, copyDir, limits.copyMaxBytes),
      request.scratchRoot);
    } else {
      await exportTree(spawner, request.repoRoot, request.commit, copyDir, limits.copyMaxBytes);
    }
    // The folder test commands write JUnit or TRX reports into; most reporters will not create it.
    await mkdir(path.join(copyDir, RESULTS_DIR), { recursive: true });
    await openUp(copyDir);

    const name = `devcrew-sandbox-${path.basename(copyDir).slice(SANDBOX_PREFIX.length).toLowerCase().replace(/[^a-z0-9]/g, "")}-${Date.now()}`;
    // Waits until Docker has the memory this run needs; the wait is not part of its time limit.
    release = await reserveMemory(spawner, limits.memoryMb + (request.database ? DATABASE_MEMORY_MB : 0), limits.totalMemoryMb);
    // v5 item E4: the tests' database, started first and ready before they run. Its start-up time is not the tests'.
    if (request.database) {
      databaseContainer = `${name}-db`;
      await capture(spawner, "docker", databaseRunArgs(databaseContainer, request.database));
      await waitForDatabase(spawner, databaseContainer, request.database);
    }
    const kept: Buffer[] = [];
    let keptBytes = 0;
    let outputBytes = 0;
    let timedOut = false;
    let outputTooLarge = false;
    const started = Date.now();
    // Killing the docker client does not stop the container: it is killed by name.
    let handle: ProcessHandle | undefined;
    const stop = async () => {
      handle?.kill();
      await capture(spawner, "docker", ["kill", name]).catch(() => undefined);
    };
    // For the screen: the output as text (a character split across two chunks is joined), and when the tests start.
    const decoder = new TextDecoder();
    const watch = request.onOutput;
    request.onStart?.();
    handle = spawner("docker", dockerRunArgs(request.image, request.command, copyDir, name, limits, {
      ...(scriptDir ? { scriptDir } : {}),
      ...(databaseContainer ? { databaseContainer } : {}),
      ...(request.packages ? { packages: request.packages } : {}),
    }), {
      onOutput: (chunk) => {
        outputBytes += chunk.length;
        if (watch && !outputTooLarge) watch(decoder.decode(chunk, { stream: true }));
        kept.push(chunk);
        keptBytes += chunk.length;
        while (keptBytes - kept[0]!.length >= limits.outputKeepBytes) keptBytes -= kept.shift()!.length;
        if (outputBytes > limits.outputMaxBytes && !outputTooLarge) {
          outputTooLarge = true;
          void stop();
        }
      },
    });
    if (outputTooLarge) void stop(); // output can arrive before the handle exists
    const timer = setTimeout(() => {
      timedOut = true;
      void stop();
    }, limits.timeoutS * 1000);
    let exitCode: number | null;
    try {
      exitCode = await handle.done;
    } finally {
      clearTimeout(timer);
    }
    if (timedOut || outputTooLarge) exitCode = null;
    const tail = Buffer.concat(kept).subarray(-limits.outputKeepBytes).toString("utf8");
    return {
      exitCode,
      passed: exitCode === 0,
      timedOut,
      outputTooLarge,
      killed: exitCode === 137,
      outputTail: tail,
      outputBytes,
      durationMs: Date.now() - started,
      reports: await readReports(copyDir),
    };
  } finally {
    await rm(copyDir, { recursive: true, force: true });
    if (scriptDir) await rm(scriptDir, { recursive: true, force: true });
    // Nothing of the database is kept: its data lived in memory, and the container goes.
    if (databaseContainer) await capture(spawner, "docker", ["rm", "-f", databaseContainer]).catch(() => undefined);
    release?.();
  }
}
