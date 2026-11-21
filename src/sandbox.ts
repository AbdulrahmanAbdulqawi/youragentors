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
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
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
  limits?: Partial<SandboxLimits>;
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
export function dockerRunArgs(image: string, command: string[], copyDir: string, name: string, limits: SandboxLimits): string[] {
  return [
    "run", "--rm", "--name", name, "--pull", "never",
    "--network", "none",
    "--read-only", "--tmpfs", "/tmp:rw,exec,size=1g",
    "--user", "1000:1000",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", String(limits.pids),
    "--cpus", String(limits.cpus),
    "--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`,
    "--env", "HOME=/tmp", "--env", "DOTNET_CLI_HOME=/tmp", "--env", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "--env", "DOTNET_NOLOGO=1",
    "--env", "npm_config_cache=/tmp/npm-cache", "--env", "CI=true",
    "--volume", `${copyDir}:/work`, "--workdir", "/work",
    image, ...command,
  ];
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
  await checkDocker(spawner, request.image);

  const copyDir = await mkdtemp(path.join(request.scratchRoot ?? tmpdir(), SANDBOX_PREFIX));
  try {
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
    handle = spawner("docker", dockerRunArgs(request.image, request.command, copyDir, name, limits), {
      onOutput: (chunk) => {
        outputBytes += chunk.length;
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
  }
}
