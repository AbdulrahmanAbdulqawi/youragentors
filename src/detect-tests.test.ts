import assert from "node:assert/strict";
import { test } from "node:test";
import { describeSuite, detectTests, MAX_FILES_READ, safePath } from "./detect-tests.ts";

/** An in-memory repository: tracked paths and their text. */
function repo(files: Record<string, string>) {
  const read: string[] = [];
  return {
    paths: Object.keys(files),
    read,
    reader: async (file: string) => {
      read.push(file);
      return files[file];
    },
  };
}

const XUNIT_PROJECT = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>
  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.8.0" /><PackageReference Include="xunit" Version="2.6.2" /></ItemGroup>
</Project>`;

test("a repository like ReelHub: .NET with Postgres, Angular with Karma and Flutter are found; the rest is left alone", async () => {
  const r = repo({
    "ReelHub.sln": "",
    "ReelHub.Server/ReelHub.Server.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>`,
    "ReelHub.Server/Program.cs": "var app = builder.Build();",
    "ReelHub.Tests/ReelHub.Tests.csproj": XUNIT_PROJECT,
    "ReelHub.Tests/Services/AuthTests.cs": "public class AuthTests { [Fact] public void Works() {} }",
    "ReelHub.Tests/Services/BillingTests.cs": "public class BillingTests { [Theory] [InlineData(1)] public void Bills(int n) {} }",
    "ReelHub.Tests/Helpers/TestDb.cs": `public static class TestDb { public const string C = "Host=localhost;Port=5432;Database=reelhub_test"; }`,
    "ReelHub.Tests/Integration/RedisTests.cs": "    /// Run with REDIS_TEST_CONNECTION=localhost:6379 dotnet test\n    // or redis://localhost\npublic class RedisTests { [Fact] public void Skipped() {} }",
    "reelhub.client/package.json": JSON.stringify({ dependencies: { "@angular/core": "^17" }, devDependencies: { karma: "~6.4", jasmine: "5" } }),
    "reelhub.client/karma.conf.js": "module.exports = () => {}",
    "reelhub.client/src/app/app.component.spec.ts": "describe('app', () => {})",
    "reelhub.client/src/app/settings/settings.service.spec.ts": "describe('settings', () => {})",
    "reelhub.client/src/app/app.component.ts": "export class AppComponent {}",
    "tools/package.json": JSON.stringify({ name: "tools", scripts: { build: "tsc" } }),
    "mobile/pubspec.yaml": "name: reelhub\ndependencies:\n  flutter:\n    sdk: flutter\n",
    "mobile/lib/main.dart": "void main() {}",
    "mobile/test/features/auth/login_test.dart": "void main() {}",
    "mobile/test/goldens/images/button.png": "",
  });
  const found = await detectTests(r.paths, r.reader);
  assert.deepEqual(found.suites, [
    { kind: "dotnet", runner: "xunit", path: "ReelHub.Tests/ReelHub.Tests.csproj", version: "8.0", testFiles: 3, needsBrowser: false, services: ["postgres"] },
    { kind: "node", runner: "karma", path: "reelhub.client", testFiles: 2, needsBrowser: true, services: [] },
    { kind: "flutter", runner: "flutter", path: "mobile", testFiles: 1, needsBrowser: false, services: [] },
  ]);
  assert.deepEqual(found.notes, []);
  assert.equal(
    describeSuite(found.suites[0]!),
    ".NET 8.0 (xunit) in ReelHub.Tests/ReelHub.Tests.csproj: 3 test files, needs Postgres",
  );
  assert.equal(describeSuite(found.suites[1]!), "Node (karma) in reelhub.client: 2 test files, needs a browser");
  // The server's own code is never read to look for tests.
  assert.ok(!r.read.includes("ReelHub.Server/Program.cs"));
});

test("the .NET version comes from the project, several targets, or a Directory.Build.props above it", async () => {
  const project = (frameworks: string) =>
    `<Project><PropertyGroup><${frameworks.includes(";") ? "TargetFrameworks" : "TargetFramework"}>${frameworks}</${frameworks.includes(";") ? "TargetFrameworks" : "TargetFramework"}></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="NUnit" /></ItemGroup></Project>`;
  const tests = "[Test] public void A() {}";
  const r = repo({
    "a/A.Tests.csproj": project("net6.0;net9.0;net8.0"),
    "a/ATests.cs": tests,
    "src/Directory.Build.props": "<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>",
    "src/b/B.Tests.csproj": `<Project><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="MSTest.TestFramework" /></ItemGroup></Project>`,
    "src/b/BTests.cs": "[TestMethod] public void B() {}",
    "old/Old.Tests.csproj": project("net48"),
    "old/OldTests.cs": tests,
    "win/Win.Tests.csproj": project("net8.0-windows"),
    "win/WinTests.cs": tests,
    "empty/Empty.Tests.csproj": project("net8.0"),
    "empty/Helper.cs": "public class Helper {}",
  });
  const found = await detectTests(r.paths, r.reader);
  assert.deepEqual(
    found.suites.map((s) => [s.path, s.runner, s.version]),
    [
      ["a/A.Tests.csproj", "nunit", "9.0"],
      ["src/b/B.Tests.csproj", "mstest", "10.0"],
    ],
  );
  assert.deepEqual(found.notes, [
    'old/Old.Tests.csproj: it targets "net48", which DevCrew has no recipe for (.NET 5 or newer is needed).',
    "win/Win.Tests.csproj: it targets Windows only, and DevCrew's test box runs Linux.",
    "empty/Empty.Tests.csproj is a test project with no tests in it.",
  ]);
});

test("Node: the runner, test files, nested packages, the version, and a broken package.json", async () => {
  const r = repo({
    ".nvmrc": "v22.11.0\n",
    "package.json": JSON.stringify({ devDependencies: { jest: "29" } }),
    "src/a.test.ts": "",
    "src/b.spec.js": "",
    "src/c.ts": "",
    "packages/web/package.json": JSON.stringify({ devDependencies: { vitest: "2" }, engines: { node: ">=20.10" } }),
    "packages/web/src/d.test.tsx": "",
    "packages/api/package.json": JSON.stringify({ scripts: { test: "node --experimental-strip-types --test" } }),
    "packages/api/test/e.ts": "",
    "packages/api/test/f.mjs": "const url = 'redis://localhost:6379';",
    "packages/bare/package.json": JSON.stringify({ devDependencies: { jest: "29" } }),
    "packages/broken/package.json": "{ not json",
    "packages/weird/package.json": "[1, 2]",
  });
  const found = await detectTests(r.paths, r.reader);
  assert.deepEqual(
    found.suites.map((s) => [s.path, s.runner, s.testFiles, s.version, s.services]),
    [
      [".", "jest", 2, "22", []],
      ["packages/api", "node-test", 2, "22", ["redis"]],
      // The root's .nvmrc pins 22, which wins over the package's minimum (>=20.10).
      ["packages/web", "vitest", 1, "22", []],
    ],
  );
  const minimum = repo({ "package.json": JSON.stringify({ devDependencies: { vitest: "2" }, engines: { node: ">=20.10" } }), "a.test.ts": "" });
  assert.equal((await detectTests(minimum.paths, minimum.reader)).suites[0]!.version, "20");
  const unknown = repo({ "package.json": JSON.stringify({ devDependencies: { vitest: "2" }, engines: { node: "*" } }), ".nvmrc": "lts/*", "a.test.ts": "" });
  assert.equal((await detectTests(unknown.paths, unknown.reader)).suites[0]!.version, undefined);
  assert.deepEqual(found.notes, [
    "packages/bare/package.json uses jest but has no test files.",
    "packages/broken/package.json is not valid JSON, so its tests could not be looked at.",
    "packages/weird/package.json is not valid JSON, so its tests could not be looked at.",
  ]);
});

test("Flutter: the release FVM pins, else the oldest the pubspec supports, else none", async () => {
  const pubspec = (environment: string) => `name: app\n${environment}dependencies:\n  flutter:\n    sdk: flutter\n`;
  const version = async (files: Record<string, string>) => {
    const r = repo({ ...files, "app/test/a_test.dart": "" });
    return (await detectTests(r.paths, r.reader)).suites[0]!.version;
  };
  assert.equal(await version({ "app/pubspec.yaml": pubspec("environment:\n  sdk: '>=3.5.0 <4.0.0'\n  flutter: '>=3.24.0'\n\n") }), "3.24.0");
  assert.equal(await version({ "app/pubspec.yaml": pubspec("environment:\r\n  flutter: ^3.27.1\r\n") }), "3.27.1");
  assert.equal(await version({ "app/pubspec.yaml": pubspec("environment:\n  flutter: '>=3.24.0'\n"), "app/.fvmrc": '{ "flutter": "3.24.5" }' }), "3.24.5");
  assert.equal(await version({ "app/pubspec.yaml": pubspec(""), "app/.fvm/fvm_config.json": '{ "flutterSdkVersion": "3.22.3" }' }), "3.22.3");
  // Anything that is not a plain release number is not passed on.
  assert.equal(await version({ "app/pubspec.yaml": pubspec("environment:\n  flutter: any\n"), "app/.fvmrc": '{ "flutter": "stable; rm -rf /" }' }), undefined);
  assert.equal(await version({ "app/pubspec.yaml": pubspec("environment:\n  sdk: '>=3.0.0'\nflutter_version: '>=3.24.0'\n") }), undefined);
});

test("Python: the outermost folder that names pytest, its test files and its version", async () => {
  const r = repo({
    "pyproject.toml": '[project]\nrequires-python = ">=3.11"\n[tool.pytest.ini_options]\naddopts = "-q"\n',
    "tests/conftest.py": "",
    "tests/unit/conftest.py": "",
    "tests/unit/test_a.py": "",
    "tests/b_test.py": "DATABASE_URL = 'postgresql://u:p@localhost:5432/db'",
    "app/main.py": "",
    "svc/requirements-dev.txt": "pytest==8.0\n",
    "svc/.python-version": "3.12.4\n",
    "svc/test_svc.py": "",
    "docs/requirements.txt": "mkdocs\n",
  });
  const found = await detectTests(r.paths, r.reader);
  assert.deepEqual(
    found.suites.map((s) => [s.path, s.testFiles, s.version, s.services]),
    [
      [".", 3, "3.11", ["postgres"]],
    ],
  );
});

test("Python in a sub-folder only, and a repository with no tests at all", async () => {
  const one = repo({ "svc/requirements-dev.txt": "pytest==8.0\n", "svc/.python-version": "3.12.4\n", "svc/test_svc.py": "", "README.md": "" });
  assert.deepEqual((await detectTests(one.paths, one.reader)).suites.map((s) => [s.path, s.version]), [["svc", "3.12"]]);
  const none = repo({ "README.md": "# hi", "index.html": "<p>", "package.json": JSON.stringify({ scripts: { build: "vite" } }) });
  assert.deepEqual(await detectTests(none.paths, none.reader), { suites: [], notes: [] });
});

test("a path DevCrew would pass on is checked: odd names are left out with a note, never used", async () => {
  for (const good of ["ReelHub.Tests/ReelHub.Tests.csproj", "reelhub.client", ".", "a/b_c-d.e"]) assert.ok(safePath(good), good);
  for (const bad of ["../x", "a/../b", "-rf", "/etc", "a b", "a$b", "a;b", "a\\b", 'a"b', "a//b", "", "a".repeat(301)]) {
    assert.ok(!safePath(bad), bad);
  }
  const r = repo({
    "my tests/X.Tests.csproj": XUNIT_PROJECT,
    "my tests/XTests.cs": "[Fact] public void X() {}",
    "web$app/package.json": JSON.stringify({ devDependencies: { jest: "29" } }),
    "web$app/a.test.js": "",
  });
  const found = await detectTests(r.paths, r.reader);
  assert.deepEqual(found.suites, []);
  assert.deepEqual(found.notes, [
    'Left out "my tests/X.Tests.csproj": its name has characters DevCrew does not pass on.',
    'Left out "web$app": its name has characters DevCrew does not pass on.',
  ]);
});

test("a huge repository is read only up to the limit, and says so", async () => {
  const files: Record<string, string> = { "T/T.Tests.csproj": XUNIT_PROJECT };
  for (let i = 0; i < MAX_FILES_READ + 10; i++) files[`T/Case${i}Tests.cs`] = "[Fact] public void A() {}";
  const r = repo(files);
  const found = await detectTests(r.paths, r.reader);
  assert.equal(r.read.length, MAX_FILES_READ);
  assert.equal(found.suites[0]!.testFiles, MAX_FILES_READ - 1);
  assert.deepEqual(found.notes, [`Only the first ${MAX_FILES_READ} files were read, so some counts may be low.`]);
});
