// v5 item E1 (decision D14): find a project's test suites when it is scanned.
//
// Plain code, no model. The repository's files are read as data: they only
// choose which of DevCrew's own recipes fits (.NET, Node, Flutter, Python) and
// fill in a path and a version, each checked against a strict pattern. A
// repository never supplies a command, an image name or a line of a Dockerfile.

export type SuiteKind = "dotnet" | "node" | "flutter" | "python";

export type Runner = "xunit" | "nunit" | "mstest" | "dotnet" | "karma" | "ng-test" | "jest" | "vitest" | "node-test" | "flutter" | "pytest";

/**
 * "docker": the tests start their own containers (Testcontainers), for a database or other service. The sealed test
 * box has no Docker and no network, so such a suite cannot run there; it is listed, never run as if it could.
 */
export type Service = "postgres" | "redis" | "docker";

export interface FoundSuite {
  kind: SuiteKind;
  runner: Runner;
  /** Where the suite lives, relative to the root: the test project file (.NET) or the package folder ("." for the root). */
  path: string;
  /** The version its recipe needs: the .NET SDK ("8.0"), Node's major version ("22"), the Flutter release ("3.24.0") or Python's ("3.12"). Absent: the recipe's default. */
  version?: string;
  /** Files that hold tests. */
  testFiles: number;
  /** Its tests run in a browser (Karma), so the box needs one. */
  needsBrowser: boolean;
  /** Services the tests expect on localhost. */
  services: Service[];
  /**
   * For a .NET solution (path is the .sln or .slnx): the test projects run after one build of it, in order. A test
   * project that starts its own containers is not among them; it stays a suite of its own, listed and not run.
   */
  projects?: string[];
  /**
   * v5 item E4: the database its tests expect on localhost, so a throwaway one can be started beside them: the
   * Postgres version and the user, password and database their own connection string names. Only values that pass a
   * strict pattern are kept; anything else falls back to Postgres' own defaults.
   */
  database?: DatabaseSetup;
}

/** A throwaway Postgres for a test run (v5, E4). */
export interface DatabaseSetup {
  kind: "postgres";
  /** The major version, "16": from the project's CI or compose file, else DEFAULT_POSTGRES. */
  version: string;
  user: string;
  password: string;
  database: string;
}

/** The Postgres major version used when the project names none. */
export const DEFAULT_POSTGRES = "16";

/** A user, password or database name DevCrew passes on to the throwaway database: plain characters only. */
const DB_VALUE = /^[A-Za-z0-9_.@-]{1,63}$/;

/**
 * The user, password and database of the first connection string to localhost in the tests' own code, as a
 * throwaway Postgres must be set up for them. A value that is built at run time, or has other characters, is left
 * to Postgres' default ("postgres"). Pure.
 */
export function postgresSetup(texts: readonly string[]): Pick<DatabaseSetup, "user" | "password" | "database"> {
  // The first user and password given as plain text, and the first database named as plain text (one built at run
  // time, like {TestDatabaseName}, is skipped): the tests that name one may expect it to exist already.
  let login: { user: string; password: string } | undefined;
  let database: string | undefined;
  for (const text of texts) {
    for (const m of text.matchAll(/Host\s*=\s*(?:localhost|127\.0\.0\.1)[^"'`\n]*/gi)) {
      const pairs = new Map(
        m[0].split(";").map((p) => p.split("=").map((x) => x.trim()) as [string, string?]).filter((p) => p[1] !== undefined).map(([k, v]) => [k.toLowerCase(), v!]),
      );
      const user = pairs.get("username") ?? pairs.get("user id") ?? pairs.get("user");
      const password = pairs.get("password");
      if (!login && user && password && DB_VALUE.test(user) && DB_VALUE.test(password)) login = { user, password };
      const named = pairs.get("database");
      if (!database && named && DB_VALUE.test(named)) database = named;
      if (login && database) return { ...login, database };
    }
  }
  return { ...(login ?? { user: "postgres", password: "postgres" }), database: database ?? "postgres" };
}

/** The project paths a solution lists, relative to the repository root; undefined when it is not a solution DevCrew reads. */
export function solutionProjects(solution: string, text: string): string[] | undefined {
  const dir = dirOf(solution);
  const paths = solution.toLowerCase().endsWith(".slnx")
    ? [...text.matchAll(/<Project\s+Path\s*=\s*"([^"]+)"/gi)].map((m) => m[1]!)
    : solution.toLowerCase().endsWith(".sln")
      ? [...text.matchAll(/^Project\("\{[^}]+\}"\)\s*=\s*"[^"]*",\s*"([^"]+)"/gim)].map((m) => m[1]!)
      : undefined;
  if (!paths) return undefined;
  const out: string[] = [];
  for (const raw of paths) {
    const parts = (dir === "." ? [] : dir.split("/")).concat(raw.replaceAll("\\", "/").split("/"));
    const resolved: string[] = [];
    let outside = false;
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (resolved.length === 0) outside = true;
        resolved.pop();
      } else resolved.push(part);
    }
    if (!outside) out.push(resolved.join("/"));
  }
  return out;
}

/**
 * Puts the .NET test projects of a solution into one suite, when at least two of them can run in the box and need
 * the same .NET version. Each project goes to the solution that lists the most test projects. Projects that start
 * their own containers keep a suite of their own, so they are still listed as not run. Pure but for reading files.
 */
async function groupBySolution(dotnet: FoundSuite[], files: readonly string[], read: ReadFile): Promise<FoundSuite[]> {
  const runnable = dotnet.filter((s) => !s.services.includes("docker"));
  const solutions: { path: string; members: FoundSuite[] }[] = [];
  for (const solution of files.filter((f) => /\.slnx?$/i.test(f) && safePath(f))) {
    const text = await read(solution);
    const listed = text === undefined ? undefined : solutionProjects(solution, text);
    if (!listed) continue;
    const members = runnable.filter((s) => listed.includes(s.path));
    if (members.length >= 2 && new Set(members.map((m) => m.version)).size === 1) solutions.push({ path: solution, members });
  }
  solutions.sort((a, b) => b.members.length - a.members.length || a.path.localeCompare(b.path));
  const taken = new Set<string>();
  const out: FoundSuite[] = [];
  for (const { path, members } of solutions) {
    const free = members.filter((m) => !taken.has(m.path));
    if (free.length < 2) continue;
    for (const m of free) taken.add(m.path);
    const runners = new Set(free.map((m) => m.runner));
    out.push({
      kind: "dotnet",
      runner: runners.size === 1 ? free[0]!.runner : "dotnet",
      path,
      version: free[0]!.version,
      testFiles: free.reduce((n, m) => n + m.testFiles, 0),
      needsBrowser: false,
      services: [...new Set(free.flatMap((m) => m.services))],
      // One throwaway database for the solution's run, set up as the first project that needs one expects.
      ...(free.find((m) => m.database)?.database ? { database: free.find((m) => m.database)!.database } : {}),
      projects: free.map((m) => m.path).sort(),
    });
  }
  return [...out, ...dotnet.filter((s) => !taken.has(s.path))];
}

export interface TestDetection {
  suites: FoundSuite[];
  /** What was seen but left out, and why, in plain words. Paths in them are repository data. */
  notes: string[];
}

/** Reads a tracked file's text; undefined when it is not readable as text. */
export type ReadFile = (file: string) => Promise<string | undefined>;

/** At most this many files are read to count tests and look for services, so a huge repository stays quick. */
export const MAX_FILES_READ = 4000;

// A path DevCrew may pass on: letters, digits, dot, dash, underscore and slash; no "..", no leading "-" or "/".
const SAFE_PATH = /^(?!-)(?!\/)[A-Za-z0-9._/-]{1,300}$/;

export function safePath(path: string): boolean {
  return SAFE_PATH.test(path) && !path.split("/").includes("..") && !path.includes("//");
}

const dirOf = (file: string): string => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".");
const baseOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
const inside = (dir: string, file: string): boolean => dir === "." || file.startsWith(`${dir}/`);

/** The files under `dir` that are not under a deeper suite folder in `others`. */
function filesOf(dir: string, files: readonly string[], others: readonly string[]): string[] {
  const deeper = others.filter((o) => o !== dir && inside(dir, o));
  return files.filter((f) => inside(dir, f) && !deeper.some((d) => inside(d, f)));
}

const DOTNET_TEST_ATTRIBUTE = /\[\s*(Fact|Theory|Test|TestCase|TestMethod|DataTestMethod)\b/;
const POSTGRES = [/\bHost\s*=\s*(localhost|127\.0\.0\.1)\b/i, /postgres(ql)?:\/\/[^\s"'@]*@(localhost|127\.0\.0\.1)\b/i, /\b(localhost|127\.0\.0\.1):5432\b/];
const REDIS = [/\b(localhost|127\.0\.0\.1):6379\b/, /redis:\/\/(localhost|127\.0\.0\.1)\b/i];
/** A test project or its code that uses Testcontainers: its tests start their own containers in Docker. */
const TESTCONTAINERS = /\bTestcontainers\b|["']testcontainers["'@/]|@testcontainers\//;
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*|<!--|--)/;

/** Finds the test suites among a repository's tracked files. Never throws on what a file holds. */
export async function detectTests(files: readonly string[], read: ReadFile): Promise<TestDetection> {
  const notes: string[] = [];
  const suites: FoundSuite[] = [];
  let reads = 0;
  let capped = false;
  const readCounted = async (file: string): Promise<string | undefined> => {
    if (reads >= MAX_FILES_READ) {
      capped = true;
      return undefined;
    }
    reads++;
    return read(file);
  };
  const servicesIn = (texts: readonly string[]): Service[] => {
    // A comment that tells a person how to start Redis by hand is not a test that needs it.
    const code = texts.map((t) => t.split("\n").filter((line) => !COMMENT_LINE.test(line)).join("\n"));
    const found: Service[] = [];
    if (code.some((t) => POSTGRES.some((p) => p.test(t)))) found.push("postgres");
    if (code.some((t) => REDIS.some((p) => p.test(t)))) found.push("redis");
    if (code.some((t) => TESTCONTAINERS.test(t))) found.push("docker");
    return found;
  };
  // v5 item E4: the Postgres version a project names in its CI or compose files, read once, for every suite that needs it.
  let postgresVersion: Promise<string> | undefined;
  const readPostgresVersion = async (): Promise<string> => {
    for (const file of files.filter((f) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$|^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f)).slice(0, 20)) {
      const m = /\bpostgres:(\d{1,2})(?!\d)/.exec((await readCounted(file)) ?? "");
      if (m) return m[1]!;
    }
    return DEFAULT_POSTGRES;
  };
  /** The throwaway database a suite's tests need beside them (E4), or none. */
  const databaseFor = async (services: Service[], texts: readonly string[]): Promise<DatabaseSetup | undefined> =>
    services.includes("postgres") ? { kind: "postgres", version: await (postgresVersion ??= readPostgresVersion()), ...postgresSetup(texts) } : undefined;
  const unsafe = (path: string): boolean => {
    if (safePath(path)) return false;
    notes.push(`Left out ${JSON.stringify(path.slice(0, 120))}: its name has characters DevCrew does not pass on.`);
    return true;
  };

  // .NET: a project file that says it is a test project.
  const projects = files.filter((f) => /\.(cs|fs)proj$/i.test(f));
  const projectDirs = projects.map(dirOf);
  for (const project of projects) {
    const text = await readCounted(project);
    if (text === undefined) continue;
    if (!/<IsTestProject>\s*true\s*</i.test(text) && !/Include\s*=\s*"Microsoft\.NET\.Test\.Sdk"/i.test(text)) continue;
    if (unsafe(project)) continue;
    const version = await dotnetVersion(project, text, files, readCounted);
    if (typeof version !== "string") {
      notes.push(`${project}: ${version.why}`);
      continue;
    }
    const runner: Runner = /Include\s*=\s*"xunit/i.test(text)
      ? "xunit"
      : /Include\s*=\s*"NUnit/i.test(text)
        ? "nunit"
        : /Include\s*=\s*"MSTest|Sdk\s*=\s*"MSTest/i.test(text)
          ? "mstest"
          : "dotnet";
    const sources = filesOf(dirOf(project), files, projectDirs).filter((f) => /\.(cs|fs)$/i.test(f));
    const configs = filesOf(dirOf(project), files, projectDirs).filter((f) => /(^|\/)appsettings[^/]*\.json$/i.test(f));
    const texts: string[] = [];
    let testFiles = 0;
    for (const file of [...sources, ...configs]) {
      const body = await readCounted(file);
      if (body === undefined) continue;
      texts.push(body);
      if (sources.includes(file) && DOTNET_TEST_ATTRIBUTE.test(body)) testFiles++;
    }
    if (testFiles === 0) {
      notes.push(`${project} is a test project with no tests in it.`);
      continue;
    }
    const services = servicesIn([text, ...texts]);
    const database = await databaseFor(services, texts);
    suites.push({ kind: "dotnet", runner, path: project, version, testFiles, needsBrowser: false, services, ...(database ? { database } : {}) });
  }

  // .NET test projects of one solution become one suite: one box, one build, every project's tests after it. Nine
  // boxes that each compiled the same code took zzpDesk's tests 13 minutes a round (2026-11-22).
  const grouped = await groupBySolution(suites.filter((s) => s.kind === "dotnet"), files, readCounted);
  suites.splice(0, suites.length, ...grouped);

  // Node: a package.json whose test tool DevCrew has a recipe for.
  const packages = files.filter((f) => baseOf(f) === "package.json" && !f.split("/").includes("node_modules"));
  const packageDirs = packages.map(dirOf);
  for (const manifest of packages) {
    const text = await readCounted(manifest);
    if (text === undefined) continue;
    let json: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      json = parsed as Record<string, unknown>;
    } catch {
      notes.push(`${manifest} is not valid JSON, so its tests could not be looked at.`);
      continue;
    }
    const deps = { ...asRecord(json.dependencies), ...asRecord(json.devDependencies) };
    const scripts = asRecord(json.scripts);
    const testScript = typeof scripts.test === "string" ? scripts.test : "";
    // Angular 20+ runs its unit tests through its own builder (ng test, with Vitest inside): it sets up describe,
    // it and TestBed. Calling Vitest by itself fails every file, so such a package is run the Angular way.
    const angularJson = "@angular/build" in deps ? await readCounted(dirOf(manifest) === "." ? "angular.json" : `${dirOf(manifest)}/angular.json`) : undefined;
    const angularUnitTest = angularJson !== undefined && /"builder"\s*:\s*"@angular\/build:unit-test"/.test(angularJson);
    const runner: Runner | undefined = angularUnitTest
      ? "ng-test"
      : "karma" in deps
      ? "karma"
      : "vitest" in deps
        ? "vitest"
        : "jest" in deps
          ? "jest"
          : /\bnode\s+(--\S+\s+)*--test\b/.test(testScript)
            ? "node-test"
            : undefined;
    if (!runner) continue;
    const dir = dirOf(manifest);
    if (unsafe(dir)) continue;
    const own = filesOf(dir, files, packageDirs).filter((f) => !f.split("/").includes("node_modules"));
    const tests = own.filter((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f) || (runner === "node-test" && /(^|\/)tests?\/[^/]+\.[cm]?[jt]s$/.test(f)));
    if (tests.length === 0) {
      notes.push(`${manifest} uses ${runner} but has no test files.`);
      continue;
    }
    const version = await nodeVersion(dir, json, files, readCounted);
    const testTexts = await readAll(tests, readCounted);
    const nodeDatabase = await databaseFor(servicesIn([text, ...testTexts]), testTexts);
    suites.push({
      kind: "node",
      runner,
      path: dir,
      ...(version ? { version } : {}),
      testFiles: tests.length,
      // Karma always runs in a browser; the Angular builder only when angular.json names browsers (else jsdom).
      needsBrowser: runner === "karma" || (runner === "ng-test" && /"browsers"\s*:/.test(angularJson ?? "")),
      // The package.json too: a testcontainers dependency is named there.
      services: servicesIn([text, ...testTexts]),
      ...(nodeDatabase ? { database: nodeDatabase } : {}),
    });
  }

  // Flutter: a pubspec.yaml on the Flutter SDK, with tests under test/.
  for (const pubspec of files.filter((f) => baseOf(f) === "pubspec.yaml")) {
    const text = await readCounted(pubspec);
    if (text === undefined || !/^\s*sdk:\s*flutter\s*$/m.test(text)) continue;
    const dir = dirOf(pubspec);
    if (unsafe(dir)) continue;
    const tests = files.filter((f) => f.startsWith(dir === "." ? "test/" : `${dir}/test/`) && f.endsWith("_test.dart"));
    if (tests.length === 0) {
      notes.push(`${pubspec} is a Flutter app with no tests under test/.`);
      continue;
    }
    const version = await flutterVersion(dir, text, files, readCounted);
    suites.push({
      kind: "flutter",
      runner: "flutter",
      path: dir,
      ...(version ? { version } : {}),
      testFiles: tests.length,
      needsBrowser: false,
      services: servicesIn(await readAll(tests, readCounted)),
    });
  }

  // Python: a folder whose settings or requirements name pytest.
  const candidates = new Set<string>();
  for (const file of files) {
    const name = baseOf(file);
    const signal = name === "pytest.ini" || name === "conftest.py"
      ? true
      : name === "pyproject.toml" || name === "setup.cfg" || name === "tox.ini" || /^requirements[^/]*\.txt$/.test(name)
        ? /\bpytest\b/.test((await readCounted(file)) ?? "")
        : false;
    if (signal) candidates.add(dirOf(file));
  }
  // conftest.py files sit in many folders of one suite: keep only the outermost folders.
  const pythonDirs = [...candidates].filter((dir) => ![...candidates].some((other) => other !== dir && dir !== "." && inside(other, dir)));
  for (const dir of pythonDirs.sort()) {
    if (unsafe(dir)) continue;
    const tests = filesOf(dir, files, []).filter((f) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(f));
    if (tests.length === 0) {
      notes.push(`${dir === "." ? "The root" : dir} names pytest but has no test files.`);
      continue;
    }
    const version = await pythonVersion(dir, files, readCounted);
    suites.push({
      kind: "python",
      runner: "pytest",
      path: dir,
      ...(version ? { version } : {}),
      testFiles: tests.length,
      needsBrowser: false,
      services: servicesIn(await readAll(tests, readCounted)),
    });
  }

  if (capped) notes.push(`Only the first ${MAX_FILES_READ} files were read, so some counts may be low.`);
  const order: SuiteKind[] = ["dotnet", "node", "flutter", "python"];
  suites.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.path.localeCompare(b.path));
  return { suites, notes };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

async function readAll(files: readonly string[], read: ReadFile): Promise<string[]> {
  const texts: string[] = [];
  for (const file of files) {
    const text = await read(file);
    if (text !== undefined) texts.push(text);
  }
  return texts;
}

/** The .NET SDK a test project needs ("8.0"), from its own file or a Directory.Build.props above it. */
async function dotnetVersion(project: string, text: string, files: readonly string[], read: ReadFile): Promise<string | { why: string }> {
  let frameworks = /<TargetFrameworks?>([^<]*)<\/TargetFrameworks?>/i.exec(text)?.[1];
  if (frameworks === undefined) {
    // The nearest Directory.Build.props, from the project's folder up to the root.
    for (let dir = dirOf(project); ; dir = dirOf(dir)) {
      const props = dir === "." ? "Directory.Build.props" : `${dir}/Directory.Build.props`;
      if (files.includes(props)) {
        frameworks = /<TargetFrameworks?>([^<]*)<\/TargetFrameworks?>/i.exec((await read(props)) ?? "")?.[1];
        break;
      }
      if (dir === ".") break;
    }
  }
  if (frameworks === undefined) return { why: "its .NET version could not be found (no TargetFramework)." };
  const versions: number[][] = [];
  let windowsOnly = false;
  for (const raw of frameworks.split(";").map((f) => f.trim()).filter(Boolean)) {
    const match = /^net(\d{1,2})\.(\d)(-[a-z]+[\d.]*)?$/i.exec(raw);
    if (!match) continue;
    if (match[3] && /^-windows/i.test(match[3])) {
      windowsOnly = true;
      continue;
    }
    versions.push([Number(match[1]), Number(match[2])]);
  }
  versions.sort((a, b) => b[0]! - a[0]! || b[1]! - a[1]!);
  const best = versions[0];
  if (best && best[0]! >= 5) return `${best[0]}.${best[1]}`;
  if (windowsOnly) return { why: "it targets Windows only, and DevCrew's test box runs Linux." };
  return { why: `it targets ${JSON.stringify(frameworks.trim().slice(0, 60))}, which DevCrew has no recipe for (.NET 5 or newer is needed).` };
}

/** Node's major version, from .nvmrc or .node-version (the package's, then the root's), then engines.node. */
async function nodeVersion(dir: string, json: Record<string, unknown>, files: readonly string[], read: ReadFile): Promise<string | undefined> {
  for (const base of dir === "." ? ["."] : [dir, "."]) {
    for (const name of [".nvmrc", ".node-version"]) {
      const file = base === "." ? name : `${base}/${name}`;
      if (!files.includes(file)) continue;
      const major = /^\s*v?(\d{2})(\.\d+){0,2}\s*$/.exec((await read(file)) ?? "")?.[1];
      if (major && Number(major) >= 16 && Number(major) <= 40) return major;
    }
  }
  const engines = asRecord(json.engines).node;
  const major = typeof engines === "string" ? /(\d{2})/.exec(engines)?.[1] : undefined;
  return major && Number(major) >= 16 && Number(major) <= 40 ? major : undefined;
}

/**
 * The Flutter release a project needs ("3.24.0"): pinned by FVM (.fvmrc, .fvm/fvm_config.json), else the
 * oldest the pubspec says it supports (environment: flutter: '>=3.24.0'). The newest Flutter can refuse an
 * older project's packages, so "stable" is only the last resort.
 */
async function flutterVersion(dir: string, pubspec: string, files: readonly string[], read: ReadFile): Promise<string | undefined> {
  const at = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const exact = /^\d{1,2}\.\d{1,3}\.\d{1,3}$/;
  for (const [file, field] of [[".fvmrc", "flutter"], [".fvm/fvm_config.json", "flutterSdkVersion"]] as const) {
    if (!files.includes(at(file))) continue;
    try {
      const value = asRecord(JSON.parse((await read(at(file))) ?? ""))[field];
      if (typeof value === "string" && exact.test(value.trim())) return value.trim();
    } catch {
      // Not JSON: fall through to the pubspec.
    }
  }
  const environment = /^environment:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(pubspec)?.[1] ?? "";
  const lowest = /^[ \t]+flutter:[ \t]*["']?[ \t]*(?:>=|\^)?[ \t]*(\d{1,2}\.\d{1,3}\.\d{1,3})\b/m.exec(environment)?.[1];
  return lowest && exact.test(lowest) ? lowest : undefined;
}

/** Python's version ("3.12"), from .python-version, then requires-python in pyproject.toml. */
async function pythonVersion(dir: string, files: readonly string[], read: ReadFile): Promise<string | undefined> {
  const at = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const pin = files.includes(at(".python-version")) ? /^\s*(3\.\d{1,2})/.exec((await read(at(".python-version"))) ?? "")?.[1] : undefined;
  if (pin) return pin;
  const requires = files.includes(at("pyproject.toml"))
    ? /requires-python\s*=\s*["'][^"']*?(3\.\d{1,2})/.exec((await read(at("pyproject.toml"))) ?? "")?.[1]
    : undefined;
  return requires;
}

/** A suite's short name for results: ".NET 8.0 (xunit) in ReelHub.Tests/ReelHub.Tests.csproj". */
export function suiteName(suite: FoundSuite): string {
  const what = {
    dotnet: `.NET ${suite.version}`,
    node: `Node${suite.version ? ` ${suite.version}` : ""}`,
    flutter: `Flutter${suite.version ? ` ${suite.version}` : ""}`,
    python: `Python${suite.version ? ` ${suite.version}` : ""}`,
  }[suite.kind];
  return `${what} (${suite.runner}) in ${suite.path}`;
}

/** One line per suite, in plain words, for the command line and the run log. */
export function describeSuite(suite: FoundSuite): string {
  const extras = [
    suite.projects ? `${suite.projects.length} test projects, built once` : "",
    suite.needsBrowser ? "needs a browser" : "",
    ...suite.services.map((s) => (s === "docker" ? "starts its own containers (Testcontainers)" : `needs ${s === "postgres" ? "Postgres" : "Redis"}`)),
  ].filter(Boolean);
  return `${suiteName(suite)}: ${suite.testFiles} test file${suite.testFiles === 1 ? "" : "s"}${extras.length ? `, ${extras.join(", ")}` : ""}`;
}
