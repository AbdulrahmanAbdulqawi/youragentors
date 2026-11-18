// A project's test setup for the sandbox (v3, decision D1): the image and the
// command, set by a person on the command line or the screen, stored with the
// project. It is never read from the repository itself, so a repository cannot
// choose what DevCrew runs.

import type { Db } from "./db.ts";
import { checkRequest, SandboxError } from "./sandbox.ts";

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
