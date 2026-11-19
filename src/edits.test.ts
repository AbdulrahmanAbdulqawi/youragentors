import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  type BaseFile,
  baseFileReader,
  checkEdits,
  EditSession,
  forbiddenFile,
  parseImplementerReply,
  type ReadBase,
  readFinalReply,
  ReplyError,
} from "./edits.ts";

/** A fake base commit: path to text, or a refusal. Paths not listed are missing. */
const fakeBase =
  (files: Record<string, string | { refused: string }>): ReadBase =>
  async (p): Promise<BaseFile> => {
    const found = files[p];
    if (found === undefined) return { missing: true };
    return typeof found === "string" ? { text: found } : found;
  };

const base = fakeBase({
  "src/cart.js": "function total(a) {\n  return a;\n}\n",
  "src/twice.js": "x = 1;\nx = 1;\n",
  "src/link.js": { refused: "it is a symbolic link, and links are not followed" },
  "src/win.cs": "class A\r\n{\r\n    int b;\r\n}\r\n",
});
const allowed = ["src/**/*.js", "src/win.cs", "test/", ".github/", ".env.local", "src/Model.Designer.cs", "src/logo.png", "package-lock.json", "Jenkinsfile", "ci/Jenkinsfile"];
const check = (edits: unknown[], files = allowed, read = base) => checkEdits({ edits, handoff: "note" }, files, read);

test("accepted edits are applied in memory, in order, and new files are marked", async () => {
  const result = await check([
    { file: "src/cart.js", find: "return a;", replace: "return a ?? 0;" },
    { file: "./src/cart.js", find: "a ?? 0", replace: "a ?? 1" },
    { file: "test/cart.test.js", content: "test();\n" },
  ]);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.accepted, [
    { index: 0, file: "src/cart.js", kind: "change" },
    { index: 1, file: "src/cart.js", kind: "change" },
    { index: 2, file: "test/cart.test.js", kind: "create" },
  ]);
  assert.equal(result.files.get("src/cart.js"), "function total(a) {\n  return a ?? 1;\n}\n", "the second edit saw the first");
  assert.deepEqual([...result.files.keys()], ["src/cart.js", "test/cart.test.js"]);
  assert.deepEqual([...result.created], ["test/cart.test.js"]);
  assert.equal(result.handoff, "note");
});

test("each kind of bad edit is refused with its reason", async () => {
  const cases: [unknown, RegExp][] = [
    [{ file: "src/cart.js", find: "a", replace: "b", content: "c" }, /^malformed/],
    [{ file: "src/cart.js", find: "return a;" }, /^malformed/],
    [{ file: "src/cart.js", find: "", replace: "x" }, /^malformed/],
    [{ file: 7, content: "x" }, /^malformed/],
    ["not an object", /^malformed/],
    [{ file: "../outside.js", content: "x" }, /may not leave the repository/],
    [{ file: "/etc/passwd", content: "x" }, /relative to the repository root/],
    [{ file: ".git/hooks/pre-commit", content: "x" }, /enter \.git/],
    [{ file: ".github/workflows/ci.yml", content: "x" }, /CI configuration/],
    [{ file: ".GitHub/workflows/ci.yml", content: "x" }, /CI configuration/],
    [{ file: "ci/Jenkinsfile", content: "x" }, /CI configuration/],
    [{ file: ".env.local", content: "KEY=1" }, /environment file/],
    [{ file: "src/Model.Designer.cs", content: "x" }, /generated code/],
    [{ file: "src/logo.png", content: "x" }, /binary, lock or media/],
    [{ file: "package-lock.json", content: "{}" }, /binary, lock or media/],
    [{ file: "README.md", content: "x" }, /the spec does not allow this file/],
    [{ file: "src/link.js", find: "a", replace: "b" }, /cannot be edited: it is a symbolic link/],
    [{ file: "src/cart.js", content: "x" }, /already exists; change it with find and replace/],
    [{ file: "src/new.js", find: "a", replace: "b" }, /no such file at the base; create it/],
    [{ file: "src/cart.js", find: "return b;", replace: "x" }, /does not occur in the file$/],
    [{ file: "src/twice.js", find: "x = 1;", replace: "x = 2;" }, /occurs 2 times in the file; it must occur exactly once/],
    [{ file: "src/cart.js", find: "return a;", replace: "return a;" }, /changes nothing/],
  ];
  for (const [edit, why] of cases) {
    const result = await check([edit]);
    assert.equal(result.accepted.length, 0, JSON.stringify(edit));
    assert.equal(result.refused.length, 1, JSON.stringify(edit));
    assert.match(result.refused[0]!.reason, why, JSON.stringify(edit));
    assert.equal(result.files.size, 0, "a refused edit changes nothing");
  }
});

test("one refused edit leaves the others, and every edit is accounted for", async () => {
  const edits = [
    { file: "src/cart.js", find: "return a;", replace: "return a + 1;" },
    { file: ".github/workflows/deploy.yml", content: "deploy: always" },
    { file: "src/cart.js", find: "nowhere", replace: "x" },
    { file: "test/a.test.js", content: "ok\n" },
    { file: "test/a.test.js", content: "again\n" },
  ];
  const result = await check(edits);
  assert.deepEqual(result.accepted.map((e) => e.index), [0, 3]);
  assert.deepEqual(
    result.refused.map((e) => [e.index, e.file, e.reason]),
    [
      [1, ".github/workflows/deploy.yml", "it is CI configuration, which DevCrew never changes"],
      [2, "src/cart.js", "its find text does not occur in the file as the earlier edits left it"],
      [4, "test/a.test.js", "an earlier edit already created this file"],
    ],
  );
  assert.equal(result.accepted.length + result.refused.length, edits.length);
  assert.equal(result.files.get("src/cart.js"), "function total(a) {\n  return a + 1;\n}\n");
  assert.equal(result.files.get("test/a.test.js"), "ok\n");
});

test("a CRLF file is edited as the model read it, with LF, and keeps CRLF", async () => {
  const result = await check([{ file: "src/win.cs", find: "{\n    int b;", replace: "{\n    int b;\n    int c;" }]);
  assert.deepEqual(result.refused, []);
  assert.equal(result.files.get("src/win.cs"), "class A\r\n{\r\n    int b;\r\n    int c;\r\n}\r\n");
});

test("replacement text is inserted literally", async () => {
  const result = await check([{ file: "src/cart.js", find: "return a;", replace: "return '$&$1';" }]);
  assert.equal(result.files.get("src/cart.js"), "function total(a) {\n  return '$&$1';\n}\n");
});

test("forbiddenFile allows ordinary source and refuses CI, env, generated and binary files", () => {
  assert.equal(forbiddenFile("src/cart.js"), undefined);
  assert.equal(forbiddenFile("docs/github.md"), undefined);
  assert.equal(forbiddenFile("src/environment.ts"), undefined);
  for (const p of [".github/CODEOWNERS", "a/.circleci/config.yml", ".gitlab-ci.yml", "build/azure-pipelines.yml", ".travis.yml"]) {
    assert.match(forbiddenFile(p) ?? "", /CI configuration/, p);
  }
  assert.match(forbiddenFile("config/.env") ?? "", /environment file/);
});

test("the reply must be the JSON asked for; a cut-off reply is never applied", () => {
  const ok = parseImplementerReply('```json\n{"edits": [{"file": "a.js", "content": "x"}], "handoff": " Done. "}\n```');
  assert.deepEqual(ok, { edits: [{ file: "a.js", content: "x" }], handoff: "Done." });
  assert.deepEqual(parseImplementerReply('{"edits": [], "handoff": "The repository has no payments module."}').edits, []);

  const cut = '{"edits": [{"file": "a.js", "content": "function f() {}\\nfunction g() {';
  assert.throws(() => parseImplementerReply(cut), (e: ReplyError) => e instanceof ReplyError && /output limit cut it off.*Nothing was applied/.test(e.message));
  assert.throws(() => parseImplementerReply("I made the change."), ReplyError);
  assert.throws(() => parseImplementerReply('{"handoff": "x"}'), /no "edits" list/);
  assert.throws(() => parseImplementerReply('{"edits": [], "handoff": "  "}'), /no "handoff" note/);
});

/** No line-ending conversion from this computer's git settings: a CRLF fixture is committed as CRLF. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("the base reader reads files at the base commit, not the working tree", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "devcrew-edits-"));
  try {
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "a.js"), "base\r\n");
    writeFileSync(path.join(repo, "data.bin"), Buffer.from([1, 0, 2]));
    writeFileSync(path.join(repo, "latin1.txt"), Buffer.from("caf\xe9\n", "latin1"));
    let linked = true;
    try {
      symlinkSync("a.js", path.join(repo, "link.js"));
    } catch {
      linked = false; // Windows without the privilege to create links
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const commit = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(path.join(repo, "a.js"), "changed on disk\n");
    writeFileSync(path.join(repo, "new.js"), "not committed\n");

    const read = baseFileReader(repo, commit);
    assert.deepEqual(await read("a.js"), { text: "base\r\n" }, "exact bytes, CRLF kept");
    assert.deepEqual(await read("new.js"), { missing: true });
    assert.deepEqual(await read("data.bin"), { refused: "it is a binary file" });
    assert.deepEqual(await read("latin1.txt"), {
      refused: "it is not UTF-8 text, so it cannot be edited without changing other lines",
    });
    if (linked) assert.deepEqual(await read("link.js"), { refused: "it is a symbolic link, and links are not followed" });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// --- Edits as tools (v4 item B2) ---

test("an edit session checks each edit the moment it is made, and a refused one can be fixed", async () => {
  const session = new EditSession(allowed, base);
  assert.deepEqual(await session.apply({ file: "src/cart.js", find: "return b;", replace: "return 0;" }), {
    ok: false,
    file: "src/cart.js",
    reason: "its find text does not occur in the file",
  });
  assert.equal(session.edited("src/cart.js"), undefined, "a refused edit changes nothing");
  assert.deepEqual(await session.apply({ file: "src/cart.js", find: "return a;", replace: "return a ?? 0;" }), {
    ok: true,
    file: "src/cart.js",
    kind: "change",
    lines: 4,
  });
  assert.equal(session.edited("src/cart.js"), "function total(a) {\n  return a ?? 0;\n}\n");
  assert.deepEqual(await session.apply({ file: ".github/workflows/ci.yml", content: "on: push\n" }), {
    ok: false,
    file: ".github/workflows/ci.yml",
    reason: "it is CI configuration, which DevCrew never changes",
  });
  // A CRLF file is seen and edited with LF breaks, and gets its CRLF back in the result.
  await session.apply({ file: "src/win.cs", find: "    int b;\n", replace: "    int b;\n    int c;\n" });
  assert.equal(session.edited("src/win.cs"), "class A\n{\n    int b;\n    int c;\n}\n");
  assert.equal(session.applied, 2);

  const result = session.result("Done.");
  assert.equal(result.files.get("src/win.cs"), "class A\r\n{\r\n    int b;\r\n    int c;\r\n}\r\n");
  assert.deepEqual(result.accepted.map((e) => [e.index, e.file]), [[1, "src/cart.js"], [3, "src/win.cs"]]);
  assert.deepEqual(result.refused.map((e) => e.index), [0, 2], "every edit is numbered in the order it was made");
});

test("a file outside the spec is accepted only with a reason, and never a forbidden one (decision D10)", async () => {
  const session = new EditSession(["src/cart.js"], fakeBase({ "src/cart.js": "a\n", "src/Program.cs": "builder.Build();\n" }));
  assert.deepEqual(await session.apply({ file: "src/Program.cs", find: "builder.Build();", replace: "builder.AddWhatsApp();\nbuilder.Build();" }), {
    ok: false,
    file: "src/Program.cs",
    reason: "the spec does not allow this file",
  });
  assert.deepEqual(await session.apply({ file: "src/Program.cs", find: "builder.Build();", replace: "x", why_outside: "   " }), {
    ok: false,
    file: "src/Program.cs",
    reason: "the spec does not allow this file",
  }, "a blank reason is no reason");
  const why = "The new service must be registered at startup, and the spec did not name Program.cs.";
  assert.deepEqual(
    await session.apply({ file: "src/Program.cs", find: "builder.Build();", replace: "builder.AddWhatsApp();\nbuilder.Build();", why_outside: why }),
    { ok: true, file: "src/Program.cs", kind: "change", lines: 3, outside: true },
  );
  assert.deepEqual(await session.apply({ file: "src/Whatsapp.cs", content: "class W {}\n", why_outside: "Its new service." }), {
    ok: true,
    file: "src/Whatsapp.cs",
    kind: "create",
    lines: 2,
    outside: true,
  });
  for (const forbidden of [".github/workflows/ci.yml", ".env", "package-lock.json"]) {
    const outcome = await session.apply({ file: forbidden, content: "x", why_outside: "The ticket says so." });
    assert.equal(outcome.ok, false, `${forbidden} stays refused, reason or not`);
  }
  // A file the spec allows is not outside it, reason or not; a second edit keeps the first reason.
  assert.deepEqual(await session.apply({ file: "src/cart.js", find: "a", replace: "b", why_outside: "x" }), { ok: true, file: "src/cart.js", kind: "change", lines: 2 });
  await session.apply({ file: "src/Program.cs", find: "builder.Build();", replace: "app.Build();", why_outside: "another reason" });
  assert.deepEqual(session.result("Done.").outside, [
    { file: "src/Program.cs", why },
    { file: "src/Whatsapp.cs", why: "Its new service." },
  ]);
  // The one-JSON reply may give a reason too.
  const viaJson = await check([{ file: "docs/setup.md", content: "x", why_outside: "Setup steps for the new channel." }], ["src/**/*.js"]);
  assert.deepEqual(viaJson.outside, [{ file: "docs/setup.md", why: "Setup steps for the new channel." }]);
});

test("with edit tools, the final reply is the handoff; the one-JSON reply still works", () => {
  assert.deepEqual(readFinalReply("  I added the WhatsApp service.\nThe page is left for spec 2.  "), {
    edits: [],
    handoff: "I added the WhatsApp service.\nThe page is left for spec 2.",
  });
  assert.deepEqual(readFinalReply('{"edits": [{"file": "a.js", "content": "x"}], "handoff": "Done."}'), {
    edits: [{ file: "a.js", content: "x" }],
    handoff: "Done.",
  });
  assert.deepEqual(readFinalReply('```json\n{"handoff": "All edits were made with the tools."}\n```'), {
    edits: [],
    handoff: "All edits were made with the tools.",
  });
  assert.throws(() => readFinalReply('{"edits": [{"file": "a.js", "find": "x'), /output limit cut it off.*Nothing was applied/);
  assert.throws(() => readFinalReply('{"edits": "a.js", "handoff": "x"}'), /not a list/);
  assert.throws(() => readFinalReply('{"edits": []}'), /no "handoff" note/);
  assert.throws(() => readFinalReply("   "), (e: unknown) => e instanceof ReplyError && /final reply is empty/.test(e.message));
});
