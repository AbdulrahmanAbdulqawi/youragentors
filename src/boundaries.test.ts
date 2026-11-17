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
