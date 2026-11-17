// The hard boundaries in CLAUDE.md, as checks that fail instead of sentences
// that can be missed. Each test reads DevCrew's own source files.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** Every folder of DevCrew's own code: the orchestrator, its scripts, the screen. */
const CODE_DIRS = ["src", "scripts", "web"];
const CODE_FILE = /\.(ts|mts|cts|js|mjs|cjs)$/;

function codeFiles(): { path: string; source: string }[] {
  const root = new URL("../", import.meta.url);
  return CODE_DIRS.flatMap((dir) =>
    readdirSync(new URL(`${dir}/`, root), { recursive: true, encoding: "utf8" })
      .filter((name) => CODE_FILE.test(name))
      .map((name) => {
        const path = `${dir}/${name.replaceAll("\\", "/")}`;
        return { path, source: readFileSync(new URL(path, root), "utf8") };
      }),
  );
}

test("only src/agent.ts talks to Claude", () => {
  // Any Anthropic package (the Agent SDK or the plain SDK) or the API's address.
  const talksToClaude = /@anthropic-ai\/|api\.anthropic\.com/;
  const files = codeFiles();

  // Guard against passing by scanning nothing: the one allowed file must be found, and must match.
  const agent = files.find((f) => f.path === "src/agent.ts");
  assert.ok(agent && talksToClaude.test(agent.source), "src/agent.ts was not found or no longer calls Claude");

  const offenders = files.filter((f) => f.path !== "src/agent.ts" && talksToClaude.test(f.source)).map((f) => f.path);
  assert.deepEqual(
    offenders,
    [],
    `${offenders.join(", ")} talks to Claude directly. Every model call must go through callClaude in ` +
      "src/agent.ts: it holds the call to its USD cap turn by turn and gives the model no built-in tools. " +
      "Pass a ModelRequest to callClaude (or take a CallModel as a dependency) instead.",
  );
});

/** Files besides src/config.ts that may read process.env, each with its reason. */
const SETTINGS_EXCEPTIONS: Record<string, string> = {
  "src/agent.ts":
    "copies the environment for the Agent SDK's subprocess, removes every CLAUDE* and ANTHROPIC* variable and puts back exactly one credential",
  "scripts/make-review-fixtures.mjs":
    "passes the environment on to git, with fixed commit dates so the fixture repository is the same on every run",
};

test("only src/config.ts reads settings, apart from the listed exceptions", () => {
  const readsSettings = [
    /\bprocess\s*\.\s*env\b/, // process.env
    /\bprocess\s*\[\s*["'`]env["'`]\s*\]/, // process["env"]
    /\{[^}]*\benv\b[^}]*\}\s*=\s*process\b/, // const { env } = process
    /\bimport\s*\{[^}]*\benv\b[^}]*\}\s*from\s*["'](?:node:)?process["']/, // import { env } from "node:process"
  ];
  const reads = (source: string) => readsSettings.some((pattern) => pattern.test(source));
  // Test files are skipped: they quote code as text (the diff fixtures contain
  // `process.env.PORT`), and they are not part of a run.
  const files = codeFiles().filter((f) => !/\.test\.[a-z]+$/.test(f.path));

  const config = files.find((f) => f.path === "src/config.ts");
  assert.ok(config && reads(config.source), "src/config.ts was not found or no longer reads process.env");

  // An exception that no longer reads settings is taken off the list, so the list stays honest.
  for (const path of Object.keys(SETTINGS_EXCEPTIONS)) {
    const file = files.find((f) => f.path === path);
    assert.ok(file && reads(file.source), `${path} no longer reads process.env: remove it from SETTINGS_EXCEPTIONS`);
  }

  const offenders = files
    .filter((f) => f.path !== "src/config.ts" && !(f.path in SETTINGS_EXCEPTIONS) && reads(f.source))
    .map((f) => f.path);
  assert.deepEqual(
    offenders,
    [],
    `${offenders.join(", ")} reads process.env directly. Settings are read only in src/config.ts, where they ` +
      "are checked and secrets are masked: add the setting to config.ts and pass it in. If a file really must " +
      "copy the environment (as src/agent.ts does for its subprocess), add it to SETTINGS_EXCEPTIONS with the reason.",
  );
});
