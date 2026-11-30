// The screen's image (Dockerfile, run on Coolify as app.youragentors.com): every folder of this repository that the
// running code reads by its own location is copied into it. On 2026-11-30 the Learn page failed online with
// "no such file or directory, open '/app/practice/lessons.json'": src/practice.ts reads practice/, and the image never
// had it, while every test passed on a machine with the whole repository.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** Folders the code reads that the screen never needs, each with why. Everything else must be in the image. */
const LOCAL_ONLY: Record<string, string> = {
  scripts: "make-implement-fixtures.mjs is run only by the implement golden set (src/implement-golden.ts), on Abdulrahman's machine",
};

/** The repository folders a source file reads by its own location: new URL("../x/", …) or path.join(import.meta.dirname, "..", "x"). */
function foldersRead(source: string): string[] {
  const byUrl = [...source.matchAll(/new URL\(\s*["'`]\.\.\/([\w.-]+)\//g)].map((m) => m[1]!);
  const byDirname = [...source.matchAll(/import\.meta\.dirname,\s*["']\.\.["'],\s*["']([\w.-]+)["']/g)].map((m) => m[1]!);
  return [...byUrl, ...byDirname];
}

test("every repository folder the running code reads is copied into the screen's image", () => {
  const read_ = new Set<string>();
  for (const name of readdirSync(new URL("./", import.meta.url))) {
    if (name.endsWith(".ts") && !name.endsWith(".test.ts")) for (const folder of foldersRead(read(`src/${name}`))) read_.add(folder);
  }
  assert.ok(read_.has("web") && read_.has("practice"), "finds the folders the screen reads (the check itself works)");

  const dockerfile = read("Dockerfile");
  const copied = new Set([...dockerfile.matchAll(/^COPY\s+([\w.-]+)\s+\.\/\1\/?\s*$/gm)].map((m) => m[1]!));
  assert.ok(copied.has("src"), "reads the Dockerfile's COPY lines (the check itself works)");
  const ignored = read(".dockerignore").split(/\r?\n/).map((line) => line.trim().replace(/\/(\*\*)?$/, ""));

  for (const folder of read_) {
    if (folder in LOCAL_ONLY) continue;
    assert.ok(copied.has(folder), `${folder}/ is read by the code but not copied into the image: add "COPY ${folder} ./${folder}" to the Dockerfile`);
    assert.ok(!ignored.includes(folder), `${folder}/ is copied but .dockerignore leaves it out`);
  }
  for (const folder of Object.keys(LOCAL_ONLY)) assert.ok(read_.has(folder), `${folder} is listed as local only but no code reads it any more`);
});
