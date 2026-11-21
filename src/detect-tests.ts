// v5 item E1 (decision D14): find a project's test suites when it is scanned.
//
// Plain code, no model. The repository's files are read as data: they only
// choose which of DevCrew's own recipes fits (.NET, Node, Flutter, Python) and
// fill in a path and a version, each checked against a strict pattern. A
// repository never supplies a command, an image name or a line of a Dockerfile.

export type SuiteKind = "dotnet" | "node" | "flutter" | "python";

export type Runner = "xunit" | "nunit" | "mstest" | "dotnet" | "karma" | "jest" | "vitest" | "node-test" | "flutter" | "pytest";

export type Service = "postgres" | "redis";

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
    return found;
  };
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
    suites.push({ kind: "dotnet", runner, path: project, version, testFiles, needsBrowser: false, services: servicesIn(texts) });
  }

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
    const runner: Runner | undefined = "karma" in deps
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
    suites.push({
      kind: "node",
      runner,
      path: dir,
      ...(version ? { version } : {}),
      testFiles: tests.length,
      needsBrowser: runner === "karma",
      services: servicesIn(await readAll(tests, readCounted)),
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
    suite.needsBrowser ? "needs a browser" : "",
    ...suite.services.map((s) => `needs ${s === "postgres" ? "Postgres" : "Redis"}`),
  ].filter(Boolean);
  return `${suiteName(suite)}: ${suite.testFiles} test file${suite.testFiles === 1 ? "" : "s"}${extras.length ? `, ${extras.join(", ")}` : ""}`;
}
