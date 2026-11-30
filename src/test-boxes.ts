// v5 item E2 (decision D14): a test box per suite, built on scan.
//
// A box is a Docker image DevCrew writes the Dockerfile for, from its own
// recipe for the suite's kind (.NET, Node, Flutter, Python). Only the suite's
// dependency files (project files, package.json and its lock file, pubspec,
// requirements) are copied into the build, never the code. The build is the
// one step with the internet on: it downloads the packages. npm runs with its
// install scripts off; `dotnet restore` and `pip install` still run the
// project's own build files, the risk D14 accepted. No DevCrew setting or
// secret goes into the build. Tests later run in the box with D1's isolation
// (no internet, no secrets, limits), through the recipe's run script, which
// the sandbox hands to the box at /devcrew/run-tests for each run. While a
// box builds, the packages it downloads are kept in a cache of that project's
// own (a BuildKit cache mount), so a rebuild downloads only what is new.
//
// Plain code, no model. The target repository is only read (git ls-tree and
// git show, through gitRead); the build folder is DevCrew's own, under the
// system temp folder, and removed afterwards.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, logRun } from "./db.ts";
import { type FoundSuite, safePath } from "./detect-tests.ts";
import { mayUseTestBoxes } from "./people.ts";
import { gitRead } from "./repo.ts";
import { type Spawner, spawnProgram } from "./sandbox.ts";

/** Bump when a recipe changes, so every box is built again on the next scan. */
export const RECIPE_VERSION = 1;

/** Every build folder is a folder with this prefix under the system temp folder. */
export const BUILD_PREFIX = "devcrew-box-";

/** The most of a failed build's log kept, from its end. */
export const LOG_KEEP_BYTES = 16 * 1024;

export const DEFAULT_NODE = "22";
export const DEFAULT_PYTHON = "3.12";

export interface BoxRecipe {
  /** The suite's name within its project: kind and place, e.g. "dotnet-reelhub.tests". */
  key: string;
  /** The image's name without its tag: devcrew-test/<project>-<key>. */
  repository: string;
  dockerfile: string;
  /**
   * What a test run executes. Not part of the box: the sandbox puts it at /devcrew/run-tests, read-only, for each run
   * (asked for by Abdulrahman, 2026-11-22), so a change to how tests run never rebuilds a box.
   */
  runScript: string;
  /** The dependency files copied into the build, relative to the repository root. */
  files: string[];
}

/** A name Docker accepts: lowercase letters, digits, dots, dashes, underscores; at most 100 characters. */
/**
 * A build cache's name: one per project and package kind. Never shared between projects: a project's own build files
 * run during its build, and a shared cache would let one project plant packages another then trusts.
 */
function cacheId(project: string, kind: "nuget" | "node" | "pip"): string {
  return `devcrew-${kind}-${dockerName(project)}`;
}

function dockerName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[._-]{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 100)
    .replace(/[._-]+$/, "");
}

const dirOf = (file: string): string => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".");
const at = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

/** The suite's key: its kind and folder, e.g. "dotnet-reelhub.tests", "node-reelhub.client", "python-root". */
export function suiteKey(suite: FoundSuite): string {
  const place = suite.kind === "dotnet" ? dirOf(suite.path) : suite.path;
  return `${suite.kind}-${place === "." ? "root" : dockerName(place.replaceAll("/", "-"))}`;
}

// Every MSBuild project kind, not only C#: a test project's references can reach an .esproj (an Angular client,
// as in ReelHub) or a shared project, whose MSBuild SDK must be downloaded while the internet is on.
const DOTNET_FILE = /(^|\/)([^/]+\.(sln|slnx|csproj|fsproj|vbproj|esproj|njsproj|sqlproj|dcproj|proj|shproj|projitems|props|targets)|nuget\.config|global\.json|packages\.lock\.json)$/i;
const NODE_LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];

/**
 * DevCrew's recipe for a suite: the Dockerfile, the run script and the files to copy.
 * Every value put into them was checked by the finder (paths) or is matched here
 * (versions); nothing else from the repository reaches them.
 */
/** MSBuild properties that turn off the npm steps of a JavaScript project (.esproj) inside a .NET build. */
const NO_NPM = "ShouldRunNpmInstall=false ShouldRunBuildScript=false";

export function recipeFor(project: string, suite: FoundSuite, files: readonly string[]): BoxRecipe | { why: string } {
  if (!safePath(suite.path)) return { why: `${JSON.stringify(suite.path.slice(0, 120))} is not a path DevCrew passes on.` };
  const key = suiteKey(suite);
  const repository = `devcrew-test/${dockerName(`${project}-${key}`)}`;
  const tracked = files.filter((f) => !f.split("/").some((part) => part === "node_modules" || part === "bin" || part === "obj") && safePath(f));
  const results = "/work/.devcrew-results";

  if (suite.kind === "dotnet") {
    if (!suite.version || !/^\d{1,2}\.\d$/.test(suite.version)) return { why: `the .NET version ${JSON.stringify(suite.version)} is not one DevCrew knows.` };
    if (suite.projects?.some((p) => !safePath(p))) return { why: "a test project of the solution has a path DevCrew does not pass on." };
    return {
      key,
      repository,
      files: tracked.filter((f) => DOTNET_FILE.test(f)),
      dockerfile: [
        `FROM mcr.microsoft.com/dotnet/sdk:${suite.version}`,
        "ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 NUGET_PACKAGES=/opt/nuget",
        "COPY deps/ /devcrew/deps/",
        // Restore with the internet on, into /opt/nuget; then that folder is NuGet's only source, so a test run restores offline.
        // The downloaded packages stay in this project's own cache, so a rebuild downloads only what is new.
        // dotnet-ef, for the migrations the implementer asks for (2026-11-23): the version of the project's own
        // Microsoft.EntityFrameworkCore.Design, read from its project files, installed while the internet is on. It is
        // installed from the root folder, so the project's own nuget.config does not choose where it comes from. A
        // project without EF Core gets none.
        `RUN --mount=type=cache,id=${cacheId(project, "nuget")},target=/devcrew-cache cd /devcrew/deps && NUGET_HTTP_CACHE_PATH=/devcrew-cache dotnet restore "${suite.path}" && chmod -R a+rX /opt/nuget` +
          ` && v=$(grep -rhoE 'Include="Microsoft\\.EntityFrameworkCore\\.Design"[^>]*Version="[0-9][0-9A-Za-z.+-]*"' . | grep -oE 'Version="[^"]*"' | head -n 1 | cut -d'"' -f2)` +
          ` && if [ -n "$v" ]; then cd / && NUGET_HTTP_CACHE_PATH=/devcrew-cache dotnet tool install dotnet-ef --version "$v" --tool-path /opt/dotnet-tools && chmod -R a+rX /opt/dotnet-tools; fi` +
          " && rm -rf /devcrew/deps",
        "ENV RestoreSources=/opt/nuget",
        "",
      ].join("\n"),
      runScript: [
        "#!/bin/sh",
        "set -e",
        // NuGet's one-time "migration" on a new home folder needs a named lock that a user without
        // privileges cannot take in the test box; its marker file tells NuGet it was already done.
        'mkdir -p "$HOME/.local/share/NuGet/Migrations" && touch "$HOME/.local/share/NuGet/Migrations/1"',
        "cd /work",
        // A .NET project can include a JavaScript one (an .esproj, as ReelHub's server includes its Angular app); building it
        // runs npm, which this box does not have and must not need: the JavaScript code has its own suite and box.
        `export ${NO_NPM}`,
        ...(suite.projects && suite.projects.length > 0
          ? [
              // A solution: compile it once, then run each test project without building it again, each into its
              // own report. A failing project does not stop the others; the script fails if any did.
              `dotnet build "${suite.path}"`,
              "status=0",
              ...suite.projects.map(
                (p, i) => `dotnet test "${p}" --no-build --logger "trx;LogFileName=r${i + 1}.trx" --results-directory ${results} || status=1`,
              ),
              'exit "$status"',
            ]
          : [`exec dotnet test "${suite.path}" --logger "trx;LogFileName=r.trx" --results-directory ${results}`]),
        "",
      ].join("\n"),
    };
  }

  if (suite.kind === "node") {
    const version = suite.version ?? DEFAULT_NODE;
    if (!/^\d{2}$/.test(version)) return { why: `the Node version ${JSON.stringify(version)} is not one DevCrew knows.` };
    const dir = suite.path;
    const lock = NODE_LOCKS.find((name) => tracked.includes(at(dir, name)));
    const install = lock === "yarn.lock"
      ? "corepack enable && yarn install --frozen-lockfile --ignore-scripts"
      : lock === "pnpm-lock.yaml"
        ? "corepack enable && pnpm install --frozen-lockfile --ignore-scripts"
        : lock
          ? "npm ci --ignore-scripts --no-audit --no-fund"
          : "npm install --ignore-scripts --no-audit --no-fund";
    const angular = suite.runner === "karma" && tracked.includes(at(dir, "angular.json"));
    const test = {
      // The tools are called from the packages the box holds; npx could try to download a missing one.
      karma: angular ? "/node_modules/.bin/ng test --watch=false --browsers=ChromeHeadless" : "/node_modules/.bin/karma start --single-run --browsers ChromeHeadless",
      jest: "/node_modules/.bin/jest --ci",
      // The JUnit report first: Angular writes --output-file for the first reporter only.
      "ng-test": `/node_modules/.bin/ng test --watch=false --progress=false --reporters=junit --reporters=default --output-file=${results}/junit.xml`,
      vitest: `/node_modules/.bin/vitest run --reporter=default --reporter=junit --outputFile.junit=${results}/junit.xml`,
      "node-test": `node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${results}/junit.xml`,
    }[suite.runner as "karma" | "ng-test" | "jest" | "vitest" | "node-test"];
    if (!test) return { why: `DevCrew has no Node recipe for ${suite.runner}.` };
    const browser = suite.needsBrowser;
    return {
      key,
      repository,
      files: [at(dir, "package.json"), ...(lock ? [at(dir, lock)] : []), ...(tracked.includes(at(dir, ".npmrc")) ? [at(dir, ".npmrc")] : [])],
      dockerfile: [
        `FROM node:${version}-bookworm-slim`,
        ...(browser
          ? [
              "RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*",
              // Chromium runs as a non-root user without kernel privileges in the test box, so without its own sandbox.
              "RUN printf '#!/bin/sh\\nexec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage \"$@\"\\n' > /devcrew-chromium && chmod 555 /devcrew-chromium",
              "ENV CHROME_BIN=/devcrew-chromium",
            ]
          : []),
        "ENV NG_CLI_ANALYTICS=false NEXT_TELEMETRY_DISABLED=1",
        "COPY deps/ /devcrew/deps/",
        // The packages go to /node_modules, above any folder: Node and the test tools look for packages in every
        // parent folder, so the copy of the code finds them with no link inside it (a link a Linux container makes
        // in the copy cannot be removed from Windows afterwards).
        // npm, yarn and pnpm keep what they download in this project's own cache, so a rebuild fetches only what is new.
        // A project with no packages gets no node_modules from npm, so it is made first (the practice restaurant,
        // 2026-11-30: "mv: cannot stat 'node_modules'").
        `RUN --mount=type=cache,id=${cacheId(project, "node")},target=/devcrew-cache cd "/devcrew/deps/${dir}" && export npm_config_cache=/devcrew-cache/npm YARN_CACHE_FOLDER=/devcrew-cache/yarn npm_config_store_dir=/devcrew-cache/pnpm && ${install} && mkdir -p node_modules && mv node_modules /node_modules && chmod -R a+rX /node_modules && rm -rf /devcrew/deps`,
        "",
      ].join("\n"),
      runScript: [
        "#!/bin/sh",
        "set -e",
        `cd "/work/${dir}"`,
        `exec ${test}`,
        "",
      ].join("\n"),
    };
  }

  if (suite.kind === "flutter") {
    const dir = suite.path;
    // The release the project names (a tag of Flutter's repository), or the stable channel when it names none.
    const release = suite.version ?? "stable";
    if (release !== "stable" && !/^\d{1,2}\.\d{1,3}\.\d{1,3}$/.test(release)) return { why: `the Flutter version ${JSON.stringify(release)} is not one DevCrew knows.` };
    return {
      key,
      repository,
      files: [at(dir, "pubspec.yaml"), ...(tracked.includes(at(dir, "pubspec.lock")) ? [at(dir, "pubspec.lock")] : [])],
      dockerfile: [
        "FROM debian:bookworm-slim",
        "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git unzip xz-utils && rm -rf /var/lib/apt/lists/*",
        // Flutter's own stable channel, from its official repository.
        `RUN git clone --depth 1 --branch ${release} https://github.com/flutter/flutter.git /opt/flutter`,
        "ENV PATH=/opt/flutter/bin:$PATH PUB_CACHE=/opt/pub-cache FLUTTER_SUPPRESS_ANALYTICS=true",
        // The test box runs as another user than the one who owns /opt/flutter; git must still read it, or Flutter
        // thinks its tools are stale and tries to rebuild them in a read-only box.
        "ENV GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/opt/flutter",
        // One throwaway test run while the internet is on, so every file a test run needs is downloaded now.
        "RUN flutter config --no-analytics && dart --disable-analytics && flutter create --template=package /tmp/warm && cd /tmp/warm && flutter test && rm -rf /tmp/warm",
        "COPY deps/ /devcrew/deps/",
        `RUN cd "/devcrew/deps/${dir}" && flutter pub get && chmod -R a+rX /opt/flutter /opt/pub-cache`,
        "",
      ].join("\n"),
      runScript: [
        "#!/bin/sh",
        "set -e",
        `cd "/work/${dir}"`,
        "export FLUTTER_ALREADY_LOCKED=true",
        "flutter pub get --offline",
        // The JSON file lets DevCrew tell failures already there from new ones (Dart's own reporter format).
        `exec flutter test --no-pub --reporter expanded --file-reporter json:${results}/flutter.json`,
        "",
      ].join("\n"),
    };
  }

  // Python
  const version = suite.version ?? DEFAULT_PYTHON;
  if (!/^3\.\d{1,2}$/.test(version)) return { why: `the Python version ${JSON.stringify(version)} is not one DevCrew knows.` };
  const dir = suite.path;
  const requirements = tracked.filter((f) => dirOf(f) === dir && /^requirements[^/]*\.txt$/.test(f.slice(f.lastIndexOf("/") + 1)));
  return {
    key,
    repository,
    files: requirements,
    dockerfile: [
      `FROM python:${version}-slim`,
      "ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1",
      "COPY deps/ /devcrew/deps/",
      // What pip downloads stays in this project's own cache, so a rebuild fetches only what is new.
      `RUN --mount=type=cache,id=${cacheId(project, "pip")},target=/devcrew-cache pip install --cache-dir /devcrew-cache pytest${requirements.map((f) => ` -r "/devcrew/deps/${f}"`).join("")}`,
      "",
    ].join("\n"),
    runScript: ["#!/bin/sh", "set -e", `cd "/work/${dir}"`, `exec python -m pytest --junitxml=${results}/junit.xml`, ""].join("\n"),
  };
}

/**
 * A fingerprint of DevCrew's recipe alone, without the project's dependency files. Stored with each box: when a
 * DevCrew update changes the recipe, a box built from the old one is out of date until the project is refreshed.
 */
export function recipeHash(recipe: BoxRecipe): string {
  // The run script is not in the box (the sandbox hands it over for each run), so it is not in the fingerprint either.
  return createHash("sha256").update(`recipe ${RECIPE_VERSION}\n${recipe.dockerfile}\n`).digest("hex").slice(0, 16);
}

/**
 * Each suite's recipe as it is now, at `commit`, by suite key: the fingerprint its box must have, and the run script a
 * test run hands to that box. A suite with no recipe is left out.
 */
export async function currentRecipes(
  project: string,
  root: string,
  commit: string,
  suites: readonly FoundSuite[],
): Promise<Map<string, { hash: string; runScript: string }>> {
  const files = (await gitRead(root, ["ls-tree", "-r", "--name-only", "-z", commit])).split("\0").filter(Boolean);
  const out = new Map<string, { hash: string; runScript: string }>();
  for (const suite of suites) {
    const recipe = recipeFor(project, suite, files);
    if (!("why" in recipe)) out.set(suiteKey(suite), { hash: recipeHash(recipe), runScript: recipe.runScript });
  }
  return out;
}

/** The box's tag: a hash of the recipe and the dependency files, so a change in either builds a new box. */
export function boxTag(recipe: BoxRecipe, contents: ReadonlyMap<string, string>): string {
  const hash = createHash("sha256").update(`recipe ${RECIPE_VERSION}\n${recipe.dockerfile}\n`);
  for (const file of [...recipe.files].sort()) hash.update(`${file}\n${contents.get(file) ?? ""}\n`);
  return hash.digest("hex").slice(0, 16);
}

export type BoxState = "building" | "ready" | "failed";

export interface BoxResult {
  suite: string;
  image: string;
  state: BoxState;
  /** Built now (false: the same box was already there). */
  built: boolean;
  /** Why it failed, or the end of the build log. */
  detail?: string;
  durationMs: number;
}

export interface BuildDeps {
  db: Db;
  spawner?: Spawner;
  /** Where build folders are made; the system temp folder unless a test gives its own. */
  scratchRoot?: string;
  timeoutS: number;
  log?: (line: string) => void;
}

/** Removes a box DevCrew built and its packages volume, if it has one. */
async function removeBox(spawner: Spawner, image: string): Promise<void> {
  await runCapture(spawner, "docker", ["image", "rm", image], 120);
  await runCapture(spawner, "docker", ["volume", "rm", "-f", packagesVolume(image)], 120);
}

/** DevCrew's own image of a throwaway Postgres (v5, E4): the official image of that major version, renamed. */
export function databaseImage(version: string): string {
  if (!/^\d{1,2}$/.test(version)) throw new Error(`"${version}" is not a Postgres major version`);
  return `devcrew-test/service-postgres:${version}`;
}

/**
 * Makes DevCrew's throwaway-database image when it is not there yet: a build of the official postgres:<version>-alpine
 * with nothing added, while the internet is on (test runs never download). It holds no project code, so every
 * project shares it. True when ready, else why not.
 */
async function prepareDatabaseImage(spawner: Spawner, version: string, scratchRoot: string | undefined, timeoutS: number | undefined): Promise<true | string> {
  const image = databaseImage(version);
  if ((await runCapture(spawner, "docker", ["image", "inspect", "--format", "{{.Id}}", image], 60)).code === 0) return true;
  const dir = await mkdtemp(path.join(scratchRoot ?? tmpdir(), BUILD_PREFIX));
  try {
    await writeFile(path.join(dir, "Dockerfile"), `FROM postgres:${version}-alpine\n`);
    const built = await runCapture(spawner, "docker", ["build", "--progress=plain", "--tag", image, "--label", "devcrew.service=postgres", dir], timeoutS);
    return built.code === 0 ? true : `building ${image} failed: ${built.tail.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The Docker volume that holds a Node box's packages for its test runs: they are mounted read-only at
 * <project>/node_modules, where a project may name them itself (ReelHub's tsconfig.json points TypeScript at
 * "node_modules/@types"), while the box keeps its own copy at /node_modules. One per box, removed with it.
 */
export function packagesVolume(image: string): string {
  return `devcrew-pkgs-${image.replace(/^devcrew-test\//, "").replace(":", "-")}`;
}

/** Written into a packages volume once it is completely filled: a fill that was cut off is never used. */
const PACKAGES_MARK = ".devcrew-filled";

/**
 * Fills a Node box's packages volume from the box itself when it is not there yet: Docker copies the box's
 * /node_modules into a new, empty volume (no network; nothing is downloaded). True when ready, else why not.
 */
async function preparePackages(spawner: Spawner, image: string, timeoutS: number | undefined): Promise<true | string> {
  const volume = packagesVolume(image);
  const inBox = (command: string, readonly: boolean) => [
    "run", "--rm", "--network", "none", "--pull", "never", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--mount", `type=volume,src=${volume},dst=/node_modules${readonly ? ",readonly" : ""}`, "--entrypoint", "sh", image, "-c", command,
  ];
  if ((await runCapture(spawner, "docker", ["volume", "inspect", "--format", "{{.Name}}", volume], 60)).code === 0) {
    if ((await runCapture(spawner, "docker", inBox(`test -f /node_modules/${PACKAGES_MARK}`, true), 120)).code === 0) return true;
    await runCapture(spawner, "docker", ["volume", "rm", "-f", volume], 120);
  }
  const filled = await runCapture(spawner, "docker", inBox(`touch /node_modules/${PACKAGES_MARK}`, false), timeoutS);
  if (filled.code === 0) return true;
  await runCapture(spawner, "docker", ["volume", "rm", "-f", volume], 120);
  return `filling ${volume} failed: ${filled.tail.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`;
}

async function runCapture(spawner: Spawner, program: string, args: string[], timeoutS?: number): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
  const kept: Buffer[] = [];
  let keptBytes = 0;
  const handle = spawner(program, args, {
    onOutput: (chunk) => {
      kept.push(chunk);
      keptBytes += chunk.length;
      while (kept.length > 1 && keptBytes - kept[0]!.length >= LOG_KEEP_BYTES) keptBytes -= kept.shift()!.length;
    },
  });
  let timedOut = false;
  const timer = timeoutS ? setTimeout(() => ((timedOut = true), handle.kill()), timeoutS * 1000) : undefined;
  let code: number | null;
  try {
    code = await handle.done;
  } catch (error) {
    return { code: null, tail: `${program} could not be started: ${(error as Error).message}`, timedOut: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { code: timedOut ? null : code, tail: Buffer.concat(kept).subarray(-LOG_KEEP_BYTES).toString("utf8"), timedOut };
}

async function record(
  db: Db,
  repo: string,
  suite: string,
  image: string,
  state: BoxState,
  detail: string | null,
  commit: string,
  durationMs: number | null,
  recipe: string | null,
): Promise<void> {
  await db.query(
    `INSERT INTO test_boxes (repo, suite, image, state, detail, commit_sha, duration_ms, recipe_hash, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (repo, suite) DO UPDATE SET image = EXCLUDED.image, state = EXCLUDED.state, detail = EXCLUDED.detail,
       commit_sha = EXCLUDED.commit_sha, duration_ms = COALESCE(EXCLUDED.duration_ms, test_boxes.duration_ms),
       recipe_hash = EXCLUDED.recipe_hash, updated_at = now()`,
    [repo, suite, image, state, detail, commit, durationMs, recipe],
  );
}

/** Projects with builds running now, so a second scan does not start the same builds again. */
const building = new Set<string>();

export function isBuilding(project: string): boolean {
  return building.has(project);
}

/**
 * Builds a box for each suite found at `commit`, one after another, and records each
 * in test_boxes. A box whose tag already exists is reused. Boxes of suites no longer
 * found are forgotten. Never throws for a failed build: the failure is recorded.
 */
export async function buildBoxes(
  deps: BuildDeps,
  project: { name: string; root: string; commit: string; suites: readonly FoundSuite[] },
): Promise<BoxResult[]> {
  const spawner = deps.spawner ?? spawnProgram;
  const log = deps.log ?? (() => {});
  // Decision D19 (G-D3): a box is built only for the owner's projects and those of trusted people, whoever asks.
  if (!(await mayUseTestBoxes(deps.db, project.name))) {
    log(`test boxes: ${project.name} is not the owner's or a trusted person's, so no box is built`);
    return [];
  }
  if (building.has(project.name)) {
    log(`test boxes: ${project.name} is already building`);
    return [];
  }
  building.add(project.name);
  try {
    const files = (await gitRead(project.root, ["ls-tree", "-r", "--name-only", "-z", project.commit])).split("\0").filter(Boolean);
    // Suites whose tests start their own containers never run in a box, so none is built for them.
    const boxed = project.suites.filter((s) => !s.services.includes("docker"));
    const keys = boxed.map(suiteKey);
    await deps.db.query("DELETE FROM test_boxes WHERE repo = $1 AND NOT (suite = ANY($2::text[]))", [project.name, keys]);
    // The images of suites no longer found (nine test projects that became one solution, say) are removed too, found
    // by the labels DevCrew puts on its own images: a box can take gigabytes.
    // (docker images cannot print a label, so the list comes first and one inspect reads every image's suite.)
    const mine = await runCapture(spawner, "docker", ["images", "--filter", `label=devcrew.project=${project.name}`, "--format", "{{.Repository}}:{{.Tag}}"], 60);
    const images = mine.code === 0 ? mine.tail.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("devcrew-test/") && !l.endsWith(":<none>")) : [];
    if (images.length > 0) {
      const labels = await runCapture(spawner, "docker", ["image", "inspect", "--format", '{{index .RepoTags 0}} {{index .Config.Labels "devcrew.suite"}}', ...images], 60);
      for (const line of labels.code === 0 ? labels.tail.split(/\r?\n/) : []) {
        const [image, suite] = line.trim().split(" ");
        if (image && suite && images.includes(image) && !keys.includes(suite)) await removeBox(spawner, image);
      }
    }
    if (boxed.length === 0) return [];

    const docker = await runCapture(spawner, "docker", ["version", "--format", "{{.Server.Version}}"], 60);
    const results: BoxResult[] = [];
    for (const suite of boxed) {
      const started = Date.now();
      const key = suiteKey(suite);
      const recipe = recipeFor(project.name, suite, files);
      const finish = async (image: string, state: BoxState, built: boolean, detail?: string) => {
        const durationMs = Date.now() - started;
        // A box that was already there keeps the time its build took; only a build records a new one.
        await record(
          deps.db, project.name, key, image, state, detail ?? null, project.commit, built || state === "failed" ? durationMs : null,
          "why" in recipe ? null : recipeHash(recipe),
        );
        await logRun(deps.db, { kind: "box-build", repo: project.name, durationMs, ok: state === "ready", detail: { suite: key, image, built, state } });
        log(`test box ${key}: ${state}${built ? " (built)" : state === "ready" ? " (already built)" : ""}${detail && state === "failed" ? `: ${detail.split("\n").filter(Boolean).at(-1)?.slice(0, 200)}` : ""}`);
        results.push({ suite: key, image, state, built, ...(detail ? { detail } : {}), durationMs });
      };
      if ("why" in recipe) {
        await finish("", "failed", false, `DevCrew has no recipe for this suite: ${recipe.why}`);
        continue;
      }
      if (docker.code !== 0) {
        await finish("", "failed", false, `Docker is not available, so no test box could be built: ${docker.tail.trim().slice(-300)}. Start Docker Desktop and refresh the project.`);
        continue;
      }
      // v5 item E4: the throwaway database its tests need, ready before any test run (which never downloads).
      if (suite.database) {
        const prepared = await prepareDatabaseImage(spawner, suite.database.version, deps.scratchRoot, deps.timeoutS);
        if (prepared !== true) {
          await finish("", "failed", false, `The database its tests need could not be prepared: ${prepared}`);
          continue;
        }
      }
      const contents = new Map<string, string>();
      for (const file of recipe.files) contents.set(file, await gitRead(project.root, ["show", `${project.commit}:${file}`]));
      const image = `${recipe.repository}:${boxTag(recipe, contents)}`;
      // A Node box is ready once its packages volume is filled too.
      const ready = async (built: boolean) => {
        const packages = suite.kind === "node" ? await preparePackages(spawner, image, deps.timeoutS) : true;
        await (packages === true ? finish(image, "ready", built) : finish(image, "failed", built, `The box's packages could not be put in place: ${packages}`));
      };
      if ((await runCapture(spawner, "docker", ["image", "inspect", "--format", "{{.Id}}", image], 60)).code === 0) {
        await ready(false);
        continue;
      }
      await record(deps.db, project.name, key, image, "building", null, project.commit, null, recipeHash(recipe));
      log(`test box ${key}: building ${image}`);

      const dir = await mkdtemp(path.join(deps.scratchRoot ?? tmpdir(), BUILD_PREFIX));
      try {
        for (const [file, text] of contents) {
          const target = path.join(dir, "deps", ...file.split("/"));
          if (!target.startsWith(path.join(dir, "deps") + path.sep)) throw new Error(`refused to write ${file} outside the build folder`);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, text);
        }
        await mkdir(path.join(dir, "deps"), { recursive: true });
        await writeFile(path.join(dir, "Dockerfile"), recipe.dockerfile);
        // The one step with the internet on (decision D14): downloading the suite's packages into the box.
        const build = await runCapture(
          spawner,
          "docker",
          ["build", "--progress=plain", "--tag", image, "--label", `devcrew.project=${project.name}`, "--label", `devcrew.suite=${key}`, dir],
          deps.timeoutS,
        );
        if (build.code !== 0) {
          await finish(image, "failed", false, build.timedOut ? `The build took longer than ${deps.timeoutS} seconds and was stopped.\n${build.tail}` : build.tail);
          continue;
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      // Older boxes of the same suite are removed; one still in use stays until the next scan.
      const listed = await runCapture(spawner, "docker", ["image", "ls", "--format", "{{.Tag}}", recipe.repository], 60);
      for (const tag of listed.code === 0 ? listed.tail.split(/\r?\n/).map((t) => t.trim()) : []) {
        if (/^[a-f0-9]{16}$/.test(tag) && `${recipe.repository}:${tag}` !== image) await removeBox(spawner, `${recipe.repository}:${tag}`);
      }
      await ready(true);
    }
    return results;
  } finally {
    building.delete(project.name);
  }
}
