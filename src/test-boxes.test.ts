// Test boxes (v5, E2) with a fake docker: the target is a real throwaway git
// repository, so each test can look at what the build folder held.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Db } from "./db.ts";
import type { FoundSuite } from "./detect-tests.ts";
import type { Spawner } from "./sandbox.ts";
import { BUILD_PREFIX, boxTag, buildBoxes, isBuilding, packagesVolume, recipeFor, suiteKey, type BoxRecipe } from "./test-boxes.ts";

const dotnet: FoundSuite = { kind: "dotnet", runner: "xunit", path: "Shop.Tests/Shop.Tests.csproj", version: "8.0", testFiles: 3, needsBrowser: false, services: ["postgres"] };
const karma: FoundSuite = { kind: "node", runner: "karma", path: "shop.client", testFiles: 2, needsBrowser: true, services: [] };
const FILES = [
  "Shop.sln",
  "NuGet.config",
  "Directory.Build.props",
  "global.json",
  "Shop.Server/Shop.Server.csproj",
  "shop.client/shop.client.esproj",
  "Shared/Shared.projitems",
  "Shop.Server/Program.cs",
  "Shop.Tests/Shop.Tests.csproj",
  "Shop.Tests/OrderTests.cs",
  "Shop.Tests/bin/Debug/x.props",
  "shop.client/package.json",
  "shop.client/package-lock.json",
  "shop.client/angular.json",
  "shop.client/.npmrc",
  "shop.client/src/app.spec.ts",
  "shop.client/node_modules/left-pad/package.json",
];

const recipe = (project: string, suite: FoundSuite, files = FILES): BoxRecipe => {
  const made = recipeFor(project, suite, files);
  assert.ok(!("why" in made), JSON.stringify(made));
  return made;
};

test(".NET: the SDK of the found version, only project files copied, packages kept for an offline restore", () => {
  const r = recipe("shop", dotnet);
  assert.equal(r.key, "dotnet-shop.tests");
  assert.equal(r.repository, "devcrew-test/shop-dotnet-shop.tests");
  // Every MSBuild project kind: an .esproj client (as in ReelHub) or a shared project needs its SDK downloaded too.
  assert.deepEqual(r.files, ["Shop.sln", "NuGet.config", "Directory.Build.props", "global.json", "Shop.Server/Shop.Server.csproj", "shop.client/shop.client.esproj", "Shared/Shared.projitems", "Shop.Tests/Shop.Tests.csproj"]);
  assert.match(r.dockerfile, /^FROM mcr\.microsoft\.com\/dotnet\/sdk:8\.0\n/);
  assert.match(r.dockerfile, /dotnet restore "Shop\.Tests\/Shop\.Tests\.csproj"/);
  assert.match(r.dockerfile, /ENV RestoreSources=\/opt\/nuget/);
  // dotnet-ef for migrations (2026-11-23): the project's own EF Core Design version, installed from the root folder.
  assert.match(r.dockerfile, /grep -rhoE 'Include="Microsoft\\\.EntityFrameworkCore\\\.Design"/);
  assert.match(r.dockerfile, /cd \/ && NUGET_HTTP_CACHE_PATH=\/devcrew-cache dotnet tool install dotnet-ef --version "\$v" --tool-path \/opt\/dotnet-tools/);
  assert.match(r.runScript, /exec dotnet test "Shop\.Tests\/Shop\.Tests\.csproj" --logger "trx;LogFileName=r\.trx" --results-directory \/work\/\.devcrew-results/);
  // NuGet's one-time migration cannot take its named lock in the test box (found on ReelHub, 2026-11-21): its marker goes first.
  assert.match(r.runScript, /touch "\$HOME\/\.local\/share\/NuGet\/Migrations\/1"\ncd \/work\nexport ShouldRunNpmInstall=false ShouldRunBuildScript=false\nexec dotnet test/);
  // The .esproj's npm steps are off: building ReelHub's server ran "npm install" and failed in the box (2026-11-22).
  // MSBuild reads the environment as properties, so the build and every test command see them.
  assert.deepEqual(recipeFor("shop", { ...dotnet, version: "8.0; rm -rf /" }, FILES), { why: 'the .NET version "8.0; rm -rf /" is not one DevCrew knows.' });
  assert.ok("why" in recipeFor("shop", { ...dotnet, path: "../x.csproj" }, FILES));
});

test("Node: a browser for Karma, the lock file decides the installer, and install scripts are always off", () => {
  const r = recipe("shop", karma);
  assert.equal(r.key, "node-shop.client");
  assert.deepEqual(r.files, ["shop.client/package.json", "shop.client/package-lock.json", "shop.client/.npmrc"]);
  assert.match(r.dockerfile, /^FROM node:22-bookworm-slim\n/);
  assert.match(r.dockerfile, /apt-get install -y --no-install-recommends chromium/);
  assert.match(r.dockerfile, /ENV CHROME_BIN=\/devcrew-chromium/);
  assert.match(r.dockerfile, /cd "\/devcrew\/deps\/shop\.client" && export npm_config_cache=\/devcrew-cache\/npm .* && npm ci --ignore-scripts/);
  // What npm downloads stays in this project's own cache between builds, never one shared with other projects.
  assert.match(r.dockerfile, /RUN --mount=type=cache,id=devcrew-node-shop,target=\/devcrew-cache /);
  // A project with no packages gets no node_modules from npm: it is made first, so the move never fails.
  assert.match(r.dockerfile, /npm ci --ignore-scripts --no-audit --no-fund && mkdir -p node_modules && mv node_modules \/node_modules && chmod -R a\+rX \/node_modules/);
  assert.match(r.runScript, /cd "\/work\/shop\.client"\nexec \/node_modules\/\.bin\/ng test --watch=false --browsers=ChromeHeadless/);

  const yarn = recipe("shop", { ...karma, runner: "jest", needsBrowser: false, version: "20" }, ["shop.client/package.json", "shop.client/yarn.lock"]);
  assert.match(yarn.dockerfile, /^FROM node:20-bookworm-slim\n/);
  assert.doesNotMatch(yarn.dockerfile, /chromium/);
  assert.match(yarn.dockerfile, /yarn install --frozen-lockfile --ignore-scripts/);
  assert.match(yarn.runScript, /exec \/node_modules\/\.bin\/jest --ci/);
  const pnpm = recipe("shop", { ...karma, runner: "vitest", needsBrowser: false }, ["shop.client/package.json", "shop.client/pnpm-lock.yaml"]);
  assert.match(pnpm.dockerfile, /pnpm install --frozen-lockfile --ignore-scripts/);
  assert.match(pnpm.runScript, /--reporter=junit --outputFile\.junit=\/work\/\.devcrew-results\/junit\.xml/);
  const bare = recipe("shop", { ...karma, path: ".", runner: "node-test", needsBrowser: false }, ["package.json"]);
  assert.equal(bare.key, "node-root");
  assert.match(bare.dockerfile, /cd "\/devcrew\/deps\/\." && export npm_config_cache=\/devcrew-cache\/npm .* && npm install --ignore-scripts/);
  assert.match(bare.runScript, /--test-reporter=junit --test-reporter-destination=\/work\/\.devcrew-results\/junit\.xml/);
  // Angular's own runner (ng test, Vitest inside): the JUnit report must be the first reporter, as Angular writes
  // --output-file only for the first. Calling Vitest by itself failed every zzpDesk file ("describe is not defined").
  const ng = recipe("shop", { ...karma, runner: "ng-test", needsBrowser: false }, ["shop.client/package.json", "shop.client/package-lock.json"]);
  assert.match(ng.runScript, /exec \/node_modules\/\.bin\/ng test --watch=false --progress=false --reporters=junit --reporters=default --output-file=\/work\/\.devcrew-results\/junit\.xml/);
  assert.doesNotMatch(ng.dockerfile, /chromium/, "jsdom: no browser");
  const plainKarma = recipe("shop", karma, ["shop.client/package.json"]);
  assert.match(plainKarma.runScript, /exec \/node_modules\/\.bin\/karma start --single-run --browsers ChromeHeadless/);
  assert.ok("why" in recipeFor("shop", { ...karma, version: "latest" }, FILES));
});

test("Flutter and Python boxes, from their official sources", () => {
  const flutter = recipe("app", { kind: "flutter", runner: "flutter", path: "mobile", testFiles: 4, needsBrowser: false, services: [] }, ["mobile/pubspec.yaml", "mobile/pubspec.lock", "mobile/lib/main.dart"]);
  assert.deepEqual(flutter.files, ["mobile/pubspec.yaml", "mobile/pubspec.lock"]);
  assert.match(flutter.dockerfile, /git clone --depth 1 --branch stable https:\/\/github\.com\/flutter\/flutter\.git/);
  const pinned = recipe("app", { kind: "flutter", runner: "flutter", path: "mobile", version: "3.24.0", testFiles: 4, needsBrowser: false, services: [] }, ["mobile/pubspec.yaml"]);
  assert.match(pinned.dockerfile, /git clone --depth 1 --branch 3\.24\.0 https:\/\/github\.com\/flutter\/flutter\.git/);
  assert.ok("why" in recipeFor("app", { kind: "flutter", runner: "flutter", path: "mobile", version: "main", testFiles: 1, needsBrowser: false, services: [] }, ["mobile/pubspec.yaml"]));
  assert.match(flutter.runScript, /flutter pub get --offline/);
  assert.ok(flutter.runScript.includes("--file-reporter json:/work/.devcrew-results/flutter.json"), flutter.runScript);
  // The test box's user does not own /opt/flutter; git must still read it, or Flutter tries to rebuild itself (found on ReelHub).
  assert.match(flutter.dockerfile, /ENV GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe\.directory GIT_CONFIG_VALUE_0=\/opt\/flutter/);
  const python = recipe("api", { kind: "python", runner: "pytest", path: "svc", testFiles: 2, needsBrowser: false, services: [] }, ["svc/requirements.txt", "svc/requirements-dev.txt", "svc/app.py", "requirements.txt"]);
  assert.deepEqual(python.files, ["svc/requirements.txt", "svc/requirements-dev.txt"]);
  assert.match(python.dockerfile, /^FROM python:3\.12-slim\n/);
  assert.match(python.dockerfile, /RUN --mount=type=cache,id=devcrew-pip-api,target=\/devcrew-cache pip install --cache-dir \/devcrew-cache pytest -r "\/devcrew\/deps\/svc\/requirements\.txt" -r "\/devcrew\/deps\/svc\/requirements-dev\.txt"/);
  assert.match(python.runScript, /exec python -m pytest --junitxml=\/work\/\.devcrew-results\/junit\.xml/);
});

test("no recipe takes a build argument, a secret or any DevCrew setting, and every name is one Docker accepts", () => {
  const suites: FoundSuite[] = [
    dotnet,
    karma,
    { kind: "flutter", runner: "flutter", path: "mobile", testFiles: 1, needsBrowser: false, services: [] },
    { kind: "python", runner: "pytest", path: ".", testFiles: 1, needsBrowser: false, services: [] },
    { ...karma, path: "A.Weird__Name/..sub--dir_", runner: "jest", needsBrowser: false },
  ];
  for (const suite of suites) {
    const r = recipe("My Project!", suite);
    assert.doesNotMatch(r.dockerfile, /\b(ARG|--secret|--build-arg)\b|DEVCREW_|ANTHROPIC|GITHUB|TOKEN|API_KEY/, suite.path);
    // A link made inside the copy cannot be removed from Windows afterwards; npx could try to download a tool.
    assert.doesNotMatch(r.runScript, /\bln\b|\bnpx\b/, suite.path);
    assert.match(r.repository, /^devcrew-test\/[a-z0-9]+([._-][a-z0-9]+)*$/, r.repository);
    assert.match(suiteKey(suite), /^[a-z0-9]+([._-][a-z0-9]+)*$/);
  }
});

test("the box's tag changes when a dependency file or the recipe changes, and only then", () => {
  const r = recipe("shop", karma);
  const a = new Map([["shop.client/package.json", "{}"], ["shop.client/package-lock.json", "1"], ["shop.client/.npmrc", ""]]);
  assert.match(boxTag(r, a), /^[a-f0-9]{16}$/);
  assert.equal(boxTag(r, new Map(a)), boxTag(r, a));
  assert.notEqual(boxTag(r, new Map([...a, ["shop.client/package-lock.json", "2"]])), boxTag(r, a));
  assert.notEqual(boxTag({ ...r, dockerfile: `${r.dockerfile}#` }, a), boxTag(r, a));
});

// ---- buildBoxes, with a fake docker and a fake database ----------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function makeProject() {
  const root = mkdtempSync(path.join(tmpdir(), "devcrew-boxes-test-"));
  const repo = path.join(root, "shop");
  const scratch = path.join(root, "scratch");
  mkdirSync(scratch);
  const files: Record<string, string> = {
    "Shop.sln": "sln",
    "NuGet.config": "<configuration/>",
    "Shop.Tests/Shop.Tests.csproj": "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>",
    "Shop.Tests/OrderTests.cs": "secret code [Fact]",
    "shop.client/package.json": "{}",
    ".env": "SECRET=1",
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const commit = git(repo, "rev-parse", "HEAD").trim();
  return { root, repo, scratch, commit };
}

function fakeDb() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = { query: async (sql: string, params: unknown[] = []) => (queries.push({ sql, params }), { rowCount: 0, rows: [] }) } as unknown as Db;
  return { db, queries };
}

/** A docker that answers by the first words of its arguments; build looks at its folder while it exists. */
function fakeDocker(answers: { version?: number; inspect?: number; build?: { code: number; output?: string; hang?: boolean }; tags?: string; images?: string; labels?: string; volume?: number; filled?: number; fill?: number } = {}) {
  const calls: string[][] = [];
  const seen: { files: string[]; dockerfile: string; runScript: string }[] = [];
  const spawner: Spawner = (program, args, options) => {
    calls.push([program, ...args]);
    const say = (text: string) => options.onOutput?.(Buffer.from(text));
    let code = 0;
    let hang = false;
    if (args[0] === "version") code = answers.version ?? 0;
    // Reading the suite labels of a project's images (the clean-up), as "image suite" lines.
    else if (args[0] === "image" && args[1] === "inspect" && args[3]!.includes("devcrew.suite")) say(answers.labels ?? "");
    else if (args[0] === "image" && args[1] === "inspect") code = answers.inspect ?? 1;
    else if (args[0] === "image" && args[1] === "ls") say(answers.tags ?? "");
    else if (args[0] === "images") say(answers.images ?? "");
    // A Node box's packages volume: there or not, completely filled or not, and filling it.
    else if (args[0] === "volume" && args[1] === "inspect") code = answers.volume ?? 1;
    else if (args[0] === "run" && args.at(-1)!.startsWith("test -f")) code = answers.filled ?? 0;
    else if (args[0] === "run") code = answers.fill ?? 0;
    else if (args[0] === "build") {
      const dir = args.at(-1)!;
      const list = (d: string, prefix = ""): string[] =>
        readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(d, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
      seen.push({ files: list(dir).sort(), dockerfile: readFileSync(path.join(dir, "Dockerfile"), "utf8"), runScript: "" });
      say(answers.build?.output ?? "#1 building\n");
      code = answers.build?.code ?? 0;
      hang = answers.build?.hang ?? false;
    }
    let kill = () => {};
    const done = new Promise<number | null>((resolve) => {
      if (hang) kill = () => resolve(null);
      else setImmediate(() => resolve(code));
    });
    return { done, kill: () => kill() };
  };
  return { spawner, calls, seen };
}

const suiteOf = (): FoundSuite => ({ ...dotnet, path: "Shop.Tests/Shop.Tests.csproj" });

test("a box is built from the dependency files only, recorded, and old boxes of the suite are removed", async () => {
  const p = makeProject();
  try {
    const { db, queries } = fakeDb();
    const docker = fakeDocker({ tags: "0123456789abcdef\nlatest\n" });
    const lines: string[] = [];
    const results = await buildBoxes(
      { db, spawner: docker.spawner, scratchRoot: p.scratch, timeoutS: 60, log: (l) => lines.push(l) },
      { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] },
    );
    assert.equal(results.length, 1);
    const [box] = results;
    assert.equal(box!.state, "ready");
    assert.equal(box!.built, true);
    assert.match(box!.image, /^devcrew-test\/shop-dotnet-shop\.tests:[a-f0-9]{16}$/);
    // Only the dependency files went into the build: no code, no .env.
    assert.deepEqual(docker.seen[0]!.files, ["Dockerfile", "deps/NuGet.config", "deps/Shop.Tests/Shop.Tests.csproj", "deps/Shop.sln"]);
    assert.match(docker.seen[0]!.dockerfile, /dotnet restore "Shop\.Tests\/Shop\.Tests\.csproj"/);
    const build = docker.calls.find((c) => c[1] === "build")!;
    assert.deepEqual(build.slice(0, 5), ["docker", "build", "--progress=plain", "--tag", box!.image]);
    assert.ok(!build.some((a) => /--build-arg|--secret|--network/.test(a)), "nothing but the defaults goes into the build");
    // The build folder is DevCrew's own and is gone afterwards.
    assert.deepEqual(readdirSync(p.scratch).filter((n) => n.startsWith(BUILD_PREFIX)), []);
    // The old box is removed, the current one and other tags are kept.
    assert.deepEqual(docker.calls.filter((c) => c[1] === "image" && c[2] === "rm"), [["docker", "image", "rm", "devcrew-test/shop-dotnet-shop.tests:0123456789abcdef"]]);
    // Recorded as building, then ready; logged as a $0 run; suites no longer found are forgotten.
    const states = queries.filter((q) => q.sql.includes("INSERT INTO test_boxes")).map((q) => q.params[3]);
    assert.deepEqual(states, ["building", "ready"]);
    assert.deepEqual(queries.find((q) => q.sql.startsWith("DELETE FROM test_boxes"))!.params, ["shop", ["dotnet-shop.tests"]]);
    const run = queries.find((q) => q.sql.includes("INSERT INTO runs"))!;
    assert.equal(run.params[0], "box-build");
    assert.equal(run.params[5], 0, "no model, no cost");
    assert.ok(lines.some((l) => /test box dotnet-shop\.tests: ready \(built\)/.test(l)));
    assert.ok(existsSync(path.join(p.repo, ".env")) && git(p.repo, "status", "--porcelain") === "", "the target is untouched");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a box that is already there is reused without building", async () => {
  const p = makeProject();
  try {
    const { db, queries } = fakeDb();
    const docker = fakeDocker({ inspect: 0 });
    const [box] = await buildBoxes({ db, spawner: docker.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    assert.equal(box!.state, "ready");
    assert.equal(box!.built, false);
    assert.ok(!docker.calls.some((c) => c[1] === "build"));
    // It keeps the time its build took: no new duration is recorded for finding it there.
    const saved = queries.find((q) => q.sql.includes("INSERT INTO test_boxes"))!;
    assert.equal(saved.params[6], null);
    assert.match(saved.sql, /COALESCE\(EXCLUDED\.duration_ms, test_boxes\.duration_ms\)/);
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a failed or too slow build is recorded with the end of its log; no Docker or no recipe is said plainly", async () => {
  const p = makeProject();
  try {
    const { db, queries } = fakeDb();
    const failed = fakeDocker({ build: { code: 1, output: `${"x".repeat(40_000)}\nerror NU1101: Unable to find package Foo.Bar\n` } });
    const [box] = await buildBoxes({ db, spawner: failed.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    assert.equal(box!.state, "failed");
    assert.match(box!.detail!, /NU1101: Unable to find package Foo\.Bar\n$/);
    assert.ok(box!.detail!.length <= 16 * 1024);
    assert.deepEqual(readdirSync(p.scratch).filter((n) => n.startsWith(BUILD_PREFIX)), [], "removed after a failure too");
    assert.equal(queries.filter((q) => q.sql.includes("INSERT INTO test_boxes")).at(-1)!.params[3], "failed");

    const slow = fakeDocker({ build: { code: 0, hang: true } });
    // A build that never ends must be stopped by the time limit; this test gives up after 5 s instead of hanging.
    let giveUp: NodeJS.Timeout | undefined;
    const [late] = await Promise.race([
      buildBoxes({ db, spawner: slow.spawner, scratchRoot: p.scratch, timeoutS: 0.05 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] }),
      new Promise<never>((_, reject) => (giveUp = setTimeout(() => reject(new Error("the slow build was never stopped")), 5000))),
    ]).finally(() => clearTimeout(giveUp));
    assert.equal(late!.state, "failed");
    assert.match(late!.detail!, /^The build took longer than 0\.05 seconds and was stopped\./);

    const none = fakeDocker({ version: 1 });
    const [off] = await buildBoxes({ db, spawner: none.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    assert.equal(off!.state, "failed");
    assert.match(off!.detail!, /^Docker is not available/);
    assert.ok(!none.calls.some((c) => c[1] === "build" || c[1] === "image"));

    const [odd] = await buildBoxes(
      { db, spawner: fakeDocker().spawner, scratchRoot: p.scratch, timeoutS: 60 },
      { name: "shop", root: p.repo, commit: p.commit, suites: [{ ...suiteOf(), version: "4.8" + "x" }] },
    );
    assert.equal(odd!.state, "failed");
    assert.match(odd!.detail!, /^DevCrew has no recipe for this suite/);

    // Decision D19 (G-D3): a project of someone who signed in with GitHub gets a box only when the owner trusts them.
    const owned = (trusted: boolean) =>
      ({
        query: async (sql: string) =>
          sql.includes("FROM project_owners") ? { rowCount: 1, rows: [{ owner: "github:5001", trusted, blocked: false }] } : { rowCount: 0, rows: [] },
      }) as unknown as Db;
    const notTrusted = fakeDocker();
    assert.deepEqual(await buildBoxes({ db: owned(false), spawner: notTrusted.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] }), []);
    assert.equal(notTrusted.calls.length, 0, "Docker was never asked");
    const trusted = fakeDocker();
    const [built] = await buildBoxes({ db: owned(true), spawner: trusted.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    assert.equal(built!.state, "ready", "a trusted person's project gets its box");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a project already building is not built twice at once, and no suites means nothing to build", async () => {
  const p = makeProject();
  try {
    const { db, queries } = fakeDb();
    const slow = fakeDocker({ build: { code: 0, hang: true } });
    const first = buildBoxes({ db, spawner: slow.spawner, scratchRoot: p.scratch, timeoutS: 0.3 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(isBuilding("shop"));
    const lines: string[] = [];
    assert.deepEqual(await buildBoxes({ db, spawner: slow.spawner, timeoutS: 60, log: (l) => lines.push(l) }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] }), []);
    assert.deepEqual(lines, ["test boxes: shop is already building"]);
    await first;
    assert.ok(!isBuilding("shop"));

    const quiet = fakeDocker();
    assert.deepEqual(await buildBoxes({ db, spawner: quiet.spawner, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [] }), []);
    // Only a look for this project's own images, to remove those of suites no longer found; nothing is built.
    assert.deepEqual(quiet.calls.map((c) => c.slice(0, 2)), [["docker", "images"]]);
    assert.deepEqual(queries.at(-1)!.params, ["shop", []], "every box of the project is forgotten");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("images of suites no longer found are removed, found by DevCrew's own labels; a suite that never runs gets no box", async () => {
  // zzpDesk, 2026-11-22: nine test projects became one solution suite; their nine boxes (gigabytes each) must go.
  const p = makeProject();
  try {
    const { db } = fakeDb();
    const docker = fakeDocker({
      // Docker's list cannot print labels: the list names the images, one inspect reads their suites.
      images: ["devcrew-test/shop-dotnet-shop.tests:aaaa", "devcrew-test/shop-dotnet-old.tests:bbbb", "someone/else:1"].join(String.fromCharCode(10)),
      labels: [
        "devcrew-test/shop-dotnet-shop.tests:aaaa dotnet-shop.tests",
        "devcrew-test/shop-dotnet-old.tests:bbbb dotnet-old.tests",
        "someone/else:1 dotnet-old.tests",
      ].join(String.fromCharCode(10)),
    });
    const containers: FoundSuite = { ...dotnet, path: "Api.Tests/Api.Tests.csproj", services: ["docker"] };
    const results = await buildBoxes({ db, spawner: docker.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf(), containers] });
    const removed = docker.calls.filter((c) => c[1] === "image" && c[2] === "rm").map((c) => c[3]);
    assert.deepEqual(removed.filter((i) => !i!.startsWith("devcrew-test/shop-dotnet-shop.tests")), ["devcrew-test/shop-dotnet-old.tests:bbbb"], "only DevCrew's own image of a vanished suite");
    assert.deepEqual(results.map((r) => r.suite), ["dotnet-shop.tests"], "no box for tests that start their own containers");
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a .NET solution suite is built once, then each test project runs without building again, each into its own report", () => {
  const solution = recipe("shop", { ...dotnet, path: "backend/Shop.slnx", projects: ["backend/tests/A.Tests/A.Tests.csproj", "backend/tests/B.Tests/B.Tests.csproj"] }, ["backend/Shop.slnx"]);
  assert.equal(solution.key, "dotnet-backend");
  assert.ok(solution.dockerfile.includes('dotnet restore "backend/Shop.slnx"'));
  assert.ok(
    solution.runScript.includes(
      'dotnet build "backend/Shop.slnx"\nstatus=0\ndotnet test "backend/tests/A.Tests/A.Tests.csproj" --no-build --logger "trx;LogFileName=r1.trx"',
    ),
    solution.runScript,
  );
  assert.ok(
    solution.runScript.includes('B.Tests.csproj" --no-build --logger "trx;LogFileName=r2.trx" --results-directory /work/.devcrew-results || status=1\nexit "$status"'),
    solution.runScript,
  );
  assert.ok("why" in recipeFor("shop", { ...dotnet, path: "backend/Shop.slnx", projects: ["../evil.csproj"] }, FILES));
});

test("a suite that needs Postgres gets DevCrew's own database image first, built once from the official image (v5, E4)", async () => {
  const p = makeProject();
  try {
    const database = { kind: "postgres" as const, version: "16", user: "postgres", password: "postgres", database: "shop_test" };
    const { db } = fakeDb();
    const docker = fakeDocker();
    const [box] = await buildBoxes({ db, spawner: docker.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [{ ...suiteOf(), database }] });
    assert.equal(box!.state, "ready");
    assert.equal(docker.seen[0]!.dockerfile, "FROM postgres:16-alpine\n", "nothing added to the official image");
    assert.deepEqual(docker.seen[0]!.files, ["Dockerfile"], "no project file goes into it");
    const builds = docker.calls.filter((c) => c[1] === "build");
    assert.deepEqual(builds[0]!.slice(0, 7), ["docker", "build", "--progress=plain", "--tag", "devcrew-test/service-postgres:16", "--label", "devcrew.service=postgres"]);
    assert.equal(builds.length, 2, "then the box itself");

    // Already there: not built again.
    const again = fakeDocker({ inspect: 0 });
    await buildBoxes({ db, spawner: again.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [{ ...suiteOf(), database }] });
    assert.ok(!again.calls.some((c) => c[1] === "build"));

    // It cannot be made: the box is not ready, and says why.
    const broken = fakeDocker({ build: { code: 1, output: "pull access denied\n" } });
    const [failed] = await buildBoxes({ db, spawner: broken.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [{ ...suiteOf(), database }] });
    assert.equal(failed!.state, "failed");
    assert.match(failed!.detail ?? "", /database its tests need could not be prepared.*pull access denied/);
    assert.deepEqual(readdirSync(p.scratch).filter((n) => n.startsWith(BUILD_PREFIX)), []);
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});

test("a Node box is ready once its packages volume is filled from the box itself, with no network; it goes with the box", async () => {
  const p = makeProject();
  try {
    const { db } = fakeDb();
    const node: FoundSuite = { ...karma, path: "shop.client" };
    const docker = fakeDocker({ inspect: 0 });
    const [box] = await buildBoxes({ db, spawner: docker.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [node] });
    assert.equal(box!.state, "ready");
    const volume = packagesVolume(box!.image);
    assert.match(volume, /^devcrew-pkgs-shop-node-shop\.client-[a-f0-9]{16}$/);
    const fill = docker.calls.find((c) => c[1] === "run")!;
    assert.equal(fill[fill.indexOf("--network") + 1], "none");
    assert.equal(fill[fill.indexOf("--mount") + 1], `type=volume,src=${volume},dst=/node_modules`, "Docker fills a new volume from the box's own packages");
    assert.equal(fill.at(-1), "touch /node_modules/.devcrew-filled", "marked complete only after it is filled");

    // Already there and complete: nothing is filled again. Cut off before its mark: emptied and filled again.
    const there = fakeDocker({ inspect: 0, volume: 0 });
    await buildBoxes({ db, spawner: there.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [node] });
    assert.deepEqual(there.calls.filter((c) => c[1] === "run").map((c) => c.at(-1)), ["test -f /node_modules/.devcrew-filled"]);
    const half = fakeDocker({ inspect: 0, volume: 0, filled: 1 });
    await buildBoxes({ db, spawner: half.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [node] });
    assert.ok(half.calls.some((c) => c[1] === "volume" && c[2] === "rm"));
    assert.equal(half.calls.filter((c) => c[1] === "run").at(-1)!.at(-1), "touch /node_modules/.devcrew-filled");

    // It cannot be filled: the box is not ready, and the half-filled volume is removed.
    const broken = fakeDocker({ inspect: 0, fill: 1 });
    const [failed] = await buildBoxes({ db, spawner: broken.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [node] });
    assert.equal(failed!.state, "failed");
    assert.match(failed!.detail ?? "", /packages could not be put in place/);
    assert.deepEqual(broken.calls.at(-1), ["docker", "volume", "rm", "-f", volume]);

    // A .NET box has no packages volume.
    const dotnetOnly = fakeDocker({ inspect: 0 });
    await buildBoxes({ db, spawner: dotnetOnly.spawner, scratchRoot: p.scratch, timeoutS: 60 }, { name: "shop", root: p.repo, commit: p.commit, suites: [suiteOf()] });
    assert.ok(!dotnetOnly.calls.some((c) => c[1] === "volume" || c[1] === "run"));
  } finally {
    rmSync(p.root, { recursive: true, force: true });
  }
});
