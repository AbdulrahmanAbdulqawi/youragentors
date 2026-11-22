// A project's test setup for the sandbox (v3, decision D1): the image and the
// command, set by a person on the command line or the screen, stored with the
// project. It is never read from the repository itself, so a repository cannot
// choose what DevCrew runs.

import type { Db } from "./db.ts";
import { type FoundSuite, suiteName } from "./detect-tests.ts";
import { BOX_RUN_SCRIPT, checkRequest, type DatabaseRequest, type PackagesMount, SandboxError } from "./sandbox.ts";
import { currentRecipes, databaseImage, packagesVolume, suiteKey } from "./test-boxes.ts";

export interface ProjectTests {
  image: string;
  command: string[];
}

/**
 * A test command as typed: words separated by spaces, or a JSON array of
 * words. There is no shell, so quotes, $ and backticks would not do what they
 * look like; they are refused rather than passed on literally.
 */
export function parseTestCommand(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SandboxError("The test command looks like a JSON array but is not valid JSON.");
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((w) => typeof w === "string" && w !== "")) {
      throw new SandboxError("The test command must be a JSON array of words, such as [\"dotnet\", \"test\"].");
    }
    return parsed as string[];
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new SandboxError("The test command is empty.");
  const odd = words.find((w) => /["'`$\\]/.test(w));
  if (odd !== undefined) {
    throw new SandboxError(
      `"${odd}" has a quote, $, backtick or backslash. The command runs without a shell, so write it as plain words, or as a JSON array for a word with spaces.`,
    );
  }
  return words;
}

/** Checks a setup against the sandbox's allowlists. Throws SandboxError. */
export function checkProjectTests(setup: ProjectTests): ProjectTests {
  if (setup.command.length > 40 || setup.command.some((w) => w.length > 400)) throw new SandboxError("The test command is too long.");
  checkRequest(setup);
  return setup;
}

/** The project's test setup, or undefined when none is set. Throws when the project does not exist. */
export async function getProjectTests(db: Db, project: string): Promise<ProjectTests | undefined> {
  const found = await db.query("SELECT test_image, test_command FROM repos WHERE name = $1", [project]);
  if (found.rowCount === 0) throw new SandboxError(`There is no project called "${project}".`);
  const row = found.rows[0] as { test_image: string | null; test_command: string[] | null };
  return row.test_image && row.test_command ? { image: row.test_image, command: row.test_command } : undefined;
}

/** One suite to run on a change: a person's setup, or a test box DevCrew built (v5, decision D14). */
export interface TestSuiteSetup extends ProjectTests {
  /** Its name for a person: "your test setup" or the suite's short name. */
  name: string;
  /** Set when the suite cannot be run: why (its box failed, is building, or was never built). */
  unavailable?: string;
  /** For a test box: DevCrew's run script, handed to the box for each run (src/sandbox.ts). */
  script?: string;
  /** The throwaway Postgres its tests expect on localhost (v5, E4): started beside each run, removed after it. */
  database?: DatabaseRequest;
  /** A Node box's packages volume and the project's folder: mounted at its node_modules for each run. */
  packages?: PackagesMount;
  /**
   * The suite can never run in a test box (its tests start their own containers): a person runs it. It does not stop
   * a proposal from being ready, but the proposal always says so (decided by Abdulrahman, 2026-11-22).
   */
  runYourself?: boolean;
}

/**
 * The suites a change is tested with (v5, E3). A setup a person typed wins over the boxes. Otherwise
 * every suite the last scan found, each in its test box with the box's own run script; a suite whose
 * box is not ready is still listed, with why, so the change is not called tested when it was not.
 * Empty: the project has neither, and its tests are not run.
 */
export async function getTestSuites(db: Db, project: string): Promise<TestSuiteSetup[]> {
  const manual = await getProjectTests(db, project);
  if (manual) return [{ name: "your test setup", ...manual }];
  const found = await db.query("SELECT root, detected_tests FROM repos WHERE name = $1", [project]);
  const row = found.rows[0] as { root: string; detected_tests: { suites?: FoundSuite[] } | null } | undefined;
  const suites = (row?.detected_tests?.suites ?? []) as FoundSuite[];
  if (suites.length === 0) return [];
  const rows = await db.query("SELECT suite, image, state, commit_sha, recipe_hash FROM test_boxes WHERE repo = $1", [project]);
  const boxes = new Map(
    (rows.rows as { suite: string; image: string; state: string; commit_sha: string | null; recipe_hash: string | null }[]).map((b) => [b.suite, b]),
  );
  // What DevCrew's recipes are now, at the commit the boxes were built from: a box from an older recipe is not used.
  const commit = [...boxes.values()].find((b) => b.commit_sha)?.commit_sha;
  let current: Map<string, { hash: string; runScript: string }> | undefined;
  let unchecked: string | undefined;
  if (row && commit) {
    try {
      current = await currentRecipes(project, row.root, commit, suites);
    } catch (error) {
      // Not known to be current, so not used: said, never assumed.
      unchecked = `DevCrew could not compare its test box with the current recipe: ${(error as Error).message.split("\n")[0]}`;
    }
  }
  return suites.map((suite) => {
    const key = suiteKey(suite);
    const box = boxes.get(key);
    // The run script from the recipe as it is now: handed to the box for each run, never baked into it.
    const script = current?.get(key)?.runScript;
    // Its tests' database (E4): DevCrew's own image of the version the project uses, set up as their connection string says.
    const database = suite.database
      ? { image: databaseImage(suite.database.version), user: suite.database.user, password: suite.database.password, database: suite.database.database }
      : undefined;
    // A Node box's packages also sit at the project's own node_modules for the run, read-only.
    const packages = suite.kind === "node" && box?.image ? { volume: packagesVolume(box.image), dir: suite.path } : undefined;
    const base = {
      name: suiteName(suite), image: box?.image ?? "", command: [BOX_RUN_SCRIPT],
      ...(script ? { script } : {}), ...(database ? { database } : {}), ...(packages ? { packages } : {}),
    };
    const outdated = box?.state === "ready" && current !== undefined && box.recipe_hash !== current.get(key)?.hash;
    // Tests that start their own containers cannot run in a box with no Docker and no network: said, not run, so
    // their failures are never blamed on a change (zzpDesk, 2026-11-22).
    if (suite.services.includes("docker")) {
      return {
        ...base,
        runYourself: true,
        unavailable:
          "its tests start their own database or services in Docker (Testcontainers), which the sealed test box does not allow; check them yourself or in CI",
      };
    }
    // A box holds no run script of its own any more: without one from the recipe, it cannot be run.
    if (box?.state === "ready" && box.image && !outdated && !unchecked && script) return base;
    const why = !box
      ? "its test box was never built (refresh the project)"
      : box.state === "ready" && unchecked
        ? unchecked
        : box.state === "ready" && !outdated && !script
        ? "DevCrew has no run script for its test box (refresh the project)"
        : outdated
        ? "its test box was built from an older DevCrew recipe (refresh the project to rebuild it)"
        : box.state === "building"
          ? "its test box is still being built"
          : "its test box failed to build (see the Projects page)";
    return { ...base, unavailable: why };
  });
}

/** Sets (or, with null, clears) the project's test setup after checking it. */
export async function setProjectTests(db: Db, project: string, setup: ProjectTests | null): Promise<void> {
  if (setup) checkProjectTests(setup);
  const updated = await db.query("UPDATE repos SET test_image = $2, test_command = $3 WHERE name = $1", [
    project,
    setup?.image ?? null,
    setup ? JSON.stringify(setup.command) : null,
  ]);
  if (updated.rowCount === 0) throw new SandboxError(`There is no project called "${project}".`);
}
