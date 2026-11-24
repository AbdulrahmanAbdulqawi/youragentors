// EF Core migrations made by `dotnet ef`, not by the model (decided by Abdulrahman, 2026-11-23: "I want to allow it to
// do so", after ReelHub's spec 5 could not pass its tests without a migration and DevCrew never writes generated files).
//
// The implementer asks for a migration by name (add_migration). After its edits, DevCrew runs `dotnet ef migrations add`
// in the project's .NET test box, on a copy of the base with the change on top, with the box's usual isolation (no
// network, no secrets, limits), through a run script of DevCrew's own. The script lists the project folder's files
// before and after, and copies the ones dotnet ef wrote or changed into the results folder, where the sandbox reads them
// back. Those files then join the change: the migration, its Designer file and the model snapshot. Plain code, no model;
// nothing here starts a program itself (the sandbox does), and nothing is written to the repository.

import { MIGRATION_NAME, type MigrationRequest } from "./edits.ts";
import { checkRepoPath } from "./review-tools.ts";
import { BOX_RUN_SCRIPT, type SandboxRequest, type SandboxResult } from "./sandbox.ts";

/** Where the .NET box keeps dotnet-ef, installed when the box is built (src/test-boxes.ts). */
export const DOTNET_EF = "/opt/dotnet-tools/dotnet-ef";
/** The list of files the script copied back, among the results. */
const MANIFEST = "devcrew-migration.txt";
/** The most files one migration may write: the migration, its Designer, the snapshot, and room to spare. */
const MAX_FILES = 12;
/** A results file the sandbox cut at 1 MB is not a whole file. */
const MAX_FILE_CHARS = 1024 * 1024;

/** A path the script is given: checked again here, so nothing a model wrote reaches the shell unchecked. */
function safe(path: string): string {
  const checked = checkRepoPath(path);
  if ("refused" in checked || checked.path !== path || !/^[A-Za-z0-9_./-]+$/.test(path)) throw new Error(`${path.slice(0, 200)} is not a path DevCrew passes to dotnet ef.`);
  return path;
}

/** The run script for one migration: DevCrew's own text, with the migration's checked name and paths. */
export function migrationScript(m: MigrationRequest): string {
  if (!MIGRATION_NAME.test(m.name)) throw new Error(`${m.name.slice(0, 100)} is not a migration name DevCrew passes to dotnet ef.`);
  const project = safe(m.project);
  const startup = safe(m.startupProject);
  const dir = project.includes("/") ? project.slice(0, project.lastIndexOf("/")) : ".";
  return [
    "#!/bin/sh",
    "set -e",
    // As the test run does: NuGet's one-time step on a new home folder needs a lock a user without privileges cannot take.
    'mkdir -p "$HOME/.local/share/NuGet/Migrations" && touch "$HOME/.local/share/NuGet/Migrations/1"',
    "cd /work",
    // A .NET project may include a JavaScript one, whose build runs npm, which this box does not have.
    "export ShouldRunNpmInstall=false ShouldRunBuildScript=false",
    `if [ ! -x ${DOTNET_EF} ]; then echo "dotnet-ef is not in this test box: refresh the project so its box is built again." >&2; exit 3; fi`,
    "out=/work/.devcrew-results",
    `list() { find '${dir}' -type f -not -path '*/bin/*' -not -path '*/obj/*' -exec md5sum {} + | sort -k2; }`,
    "list > /tmp/devcrew-before",
    `${DOTNET_EF} migrations add '${m.name}' --project '${project}' --startup-project '${startup}' --no-color`,
    "list > /tmp/devcrew-after",
    `: > "$out/${MANIFEST}"`,
    "n=0",
    // Every file whose content is new or changed: dotnet ef wrote it.
    'grep -vxFf /tmp/devcrew-before /tmp/devcrew-after | while read -r sum file; do n=$((n + 1)); cp "$file" "$out/gen-$n"; printf \'gen-%s\\t%s\\n\' "$n" "$file" >> "$out/' + MANIFEST + '"; done',
    "",
  ].join("\n");
}

/** The files dotnet ef wrote, read back from a finished run; or why there are none. */
export function readMigration(result: SandboxResult, m: MigrationRequest): { files: Map<string, string> } | { error: string } {
  const tail = result.outputTail.slice(-3000).trim();
  if (result.timedOut) return { error: "dotnet ef did not finish in time" };
  if (result.exitCode !== 0) return { error: `dotnet ef migrations add ${m.name} failed (exit ${result.exitCode ?? "killed"}):\n${tail}` };
  const manifest = result.reports[MANIFEST];
  if (manifest === undefined) return { error: "dotnet ef finished, but the list of the files it wrote is missing" };
  const dir = m.project.includes("/") ? m.project.slice(0, m.project.lastIndexOf("/") + 1) : "";
  const files = new Map<string, string>();
  for (const line of manifest.split("\n").filter(Boolean)) {
    const [name, raw] = line.split("\t");
    const path = (raw ?? "").replace(/^\.\//, "");
    const checked = checkRepoPath(path);
    // Only files inside the migration's project: dotnet ef writes nothing else, and nothing else is taken.
    if ("refused" in checked || !path.startsWith(dir)) return { error: `dotnet ef wrote ${path.slice(0, 200)}, outside ${dir || "the project"}: nothing was taken` };
    const text = name ? result.reports[name] : undefined;
    if (text === undefined || text.length >= MAX_FILE_CHARS) return { error: `the file dotnet ef wrote at ${path} could not be read back whole` };
    files.set(checked.path, text);
  }
  if (files.size === 0) return { error: `dotnet ef migrations add ${m.name} wrote no file: the model may have no change to migrate` };
  if (files.size > MAX_FILES) return { error: `dotnet ef wrote ${files.size} files, more than a migration does: nothing was taken` };
  return { files };
}

/**
 * Makes one migration: runs the script in the .NET test box on the base with `patch` on top, and returns the files
 * dotnet ef wrote, or why it could not. A box that is missing or failing is an error too, never a silent skip.
 */
export async function makeMigration(
  run: (request: SandboxRequest) => Promise<SandboxResult>,
  box: { image: string },
  change: { repoRoot: string; baseCommit: string; patch: string },
  m: MigrationRequest,
): Promise<{ files: Map<string, string> } | { error: string }> {
  let script: string;
  try {
    script = migrationScript(m);
  } catch (error) {
    return { error: (error as Error).message };
  }
  try {
    const result = await run({ repoRoot: change.repoRoot, commit: change.baseCommit, patch: change.patch, image: box.image, command: [BOX_RUN_SCRIPT], script });
    return readMigration(result, m);
  } catch (error) {
    return { error: `the test box could not run dotnet ef: ${(error as Error).message}` };
  }
}
