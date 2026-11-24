import assert from "node:assert/strict";
import { test } from "node:test";
import { EditSession, MIGRATIONS_BY_TOOL } from "./edits.ts";
import { makeMigration, migrationScript, readMigration } from "./migrations.ts";
import type { SandboxRequest, SandboxResult } from "./sandbox.ts";

const m = { name: "AddTemplateColumns", project: "Shop.Data/Shop.Data.csproj", startupProject: "Shop.Server/Shop.Server.csproj" };
const result = (over: Partial<SandboxResult> = {}): SandboxResult => ({
  exitCode: 0, passed: true, timedOut: false, outputTooLarge: false, killed: false, outputTail: "Done.", outputBytes: 5, durationMs: 1000, reports: {}, ...over,
});

test("the box's script runs dotnet ef with the checked name and projects, and copies back only what changed in the project", () => {
  const script = migrationScript(m);
  assert.match(script, /\/opt\/dotnet-tools\/dotnet-ef migrations add 'AddTemplateColumns' --project 'Shop\.Data\/Shop\.Data\.csproj' --startup-project 'Shop\.Server\/Shop\.Server\.csproj' --no-color/);
  assert.match(script, /find 'Shop\.Data' -type f -not -path '\*\/bin\/\*' -not -path '\*\/obj\/\*'/);
  assert.match(script, /grep -vxFf \/tmp\/devcrew-before \/tmp\/devcrew-after/);
  assert.match(script, /export ShouldRunNpmInstall=false/);
  // Nothing a model wrote reaches the shell unchecked.
  for (const bad of [{ ...m, name: "x'; rm -rf / #" }, { ...m, project: "a b/c.csproj" }, { ...m, startupProject: "../x.csproj" }, { ...m, project: "Shop.Data/$(x).csproj" }]) {
    assert.throws(() => migrationScript(bad), /not a (migration name|path) DevCrew passes/, JSON.stringify(bad));
  }
});

test("the files dotnet ef wrote are read back whole, only from the migration's project", () => {
  const reports = {
    "devcrew-migration.txt": "gen-1\tShop.Data/Migrations/20261123_AddTemplateColumns.cs\ngen-2\tShop.Data/Migrations/ShopDbContextModelSnapshot.cs\n",
    "gen-1": "public partial class AddTemplateColumns : Migration {}\n",
    "gen-2": "partial class ShopDbContextModelSnapshot {}\n",
  };
  const read = readMigration(result({ reports }), m);
  assert.ok("files" in read);
  assert.deepEqual([...read.files.keys()], ["Shop.Data/Migrations/20261123_AddTemplateColumns.cs", "Shop.Data/Migrations/ShopDbContextModelSnapshot.cs"]);

  const outside = readMigration(result({ reports: { ...reports, "devcrew-migration.txt": "gen-1\tShop.Server/Program.cs\n" } }), m);
  assert.match((outside as { error: string }).error, /outside Shop\.Data\/: nothing was taken/);
  const cut = readMigration(result({ reports: { ...reports, "gen-1": "x".repeat(1024 * 1024) } }), m);
  assert.match((cut as { error: string }).error, /could not be read back whole/);
  assert.match((readMigration(result({ reports: { "devcrew-migration.txt": "" } }), m) as { error: string }).error, /wrote no file/);
  const failed = readMigration(result({ exitCode: 1, passed: false, outputTail: "Build FAILED.\nerror CS0246: The type 'Foo' could not be found" }), m);
  assert.match((failed as { error: string }).error, /^dotnet ef migrations add AddTemplateColumns failed \(exit 1\):\nBuild FAILED\.\nerror CS0246/);
});

test("a migration is made in the given box, on the base with the change on top, through the box's run script", async () => {
  const seen: SandboxRequest[] = [];
  const run = async (request: SandboxRequest) => {
    seen.push(request);
    return result({ reports: { "devcrew-migration.txt": "gen-1\tShop.Data/Migrations/X.cs\n", "gen-1": "x\n" } });
  };
  const made = await makeMigration(run, { image: "devcrew-test/shop-dotnet" }, { repoRoot: "/repo", baseCommit: "abc", patch: "diff" }, m);
  assert.ok("files" in made);
  assert.deepEqual([seen[0]!.image, seen[0]!.command, seen[0]!.commit, seen[0]!.patch], ["devcrew-test/shop-dotnet", ["/devcrew/run-tests"], "abc", "diff"]);
  assert.match(seen[0]!.script!, /dotnet-ef migrations add 'AddTemplateColumns'/);
  const broken = await makeMigration(async () => { throw new Error("Docker is not available"); }, { image: "devcrew-test/shop-dotnet" }, { repoRoot: "/repo", baseCommit: "abc", patch: "diff" }, m);
  assert.match((broken as { error: string }).error, /^the test box could not run dotnet ef: Docker is not available/);
});

test("where a spec allows a migrations folder, only dotnet ef writes there; the implementer asks for a migration instead", async () => {
  const base = new Map([["Shop.Data/Shop.Data.csproj", "<Project />"], ["Shop.Server/Shop.Server.csproj", "<Project />"], ["Shop.Data/Order.cs", "class Order {}\n"]]);
  const readBase = async (p: string) => (base.has(p) ? { text: base.get(p)! } : { missing: true as const });
  const session = new EditSession(["Shop.Data/Order.cs", "Shop.Data/Migrations/*"], readBase);
  const hand = await session.apply({ file: "Shop.Data/Migrations/20261123_Add.cs", content: "class Add {}" });
  assert.deepEqual(hand, { ok: false, file: "Shop.Data/Migrations/20261123_Add.cs", reason: MIGRATIONS_BY_TOOL });
  assert.match(await session.requestMigration({ name: "add", project: m.project, startupProject: m.startupProject }), /^Refused: the name must be a C# class name/);
  assert.match(await session.requestMigration({ name: "AddX", project: "Shop.Data/Order.cs", startupProject: m.startupProject }), /is not a \.csproj file/);
  assert.match(await session.requestMigration({ name: "AddX", project: m.project, startupProject: "Nope/Nope.csproj" }), /no project file Nope\/Nope\.csproj/);
  assert.match(await session.requestMigration({ name: "AddX", project: m.project, startupProject: m.startupProject }), /^Recorded: after your edits, DevCrew runs dotnet ef migrations add AddX/);
  assert.deepEqual(session.result("done").migration, { name: "AddX", project: m.project, startupProject: m.startupProject });

  // A spec without a migrations folder has none, and its migrations folders are edited like any other file.
  const plain = new EditSession(["Shop.Data/Order.cs"], readBase);
  assert.match(await plain.requestMigration({ name: "AddX", project: m.project, startupProject: m.startupProject }), /does not allow a migrations folder/);
  const other = new EditSession(["Shop.Data/Order.cs", "Shop.Server/Migrations/*"], readBase);
  assert.match(await other.requestMigration({ name: "AddX", project: m.project, startupProject: m.startupProject }), /does not allow Shop\.Data\/Migrations\//);
});
