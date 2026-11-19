import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { findTools, folderListing, GREP_MATCHES_PER_FILE, grepAtCommit, listFolderAtCommit, repoOverview } from "./find-tools.ts";

let repo: string;
let commit: string;
const options = { maxBytes: 9000, boundary: "b0und" };

before(() => {
  repo = mkdtempSync(path.join(tmpdir(), "devcrew-find-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  const files: Record<string, string> = {
    "Program.cs": "builder.Services.AddScoped<ITokenProtector, TokenProtector>();\nbuilder.Services.AddScoped<IInstagramService, InstagramService>();\n",
    "Services/TokenProtector.cs": "public class TokenProtector : ITokenProtector\n{\n    public string Protect(string token) => token;\n}\n",
    "Services/Instagram/InstagramService.cs": "public class InstagramService(ITokenProtector protector) { }\n",
    "Services/Instagram/Client.cs": "// calls the Graph API\n",
    "client/package-lock.json": '{"ITokenProtector": "in a lock file"}\n',
    "client/src/app.ts": `${"x".repeat(1000)} ITokenProtector minified\n`,
    "notes/many.txt": Array.from({ length: 40 }, (_, i) => `TODO ${i}`).join("\n") + "\n",
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  commit = git("rev-parse", "HEAD").trim();
  // A later change the tools must not see: they read the commit, not the folder.
  writeFileSync(path.join(repo, "Program.cs"), "changed after the commit ITokenProtector\n");
});

after(() => rmSync(repo, { recursive: true, force: true }));

test("grep finds exact text at the commit, fenced, with paths and line numbers", async () => {
  const out = await grepAtCommit(repo, commit, { pattern: "ITokenProtector" }, options);
  assert.ok(out.startsWith('<grep-b0und pattern="ITokenProtector">\n'));
  assert.match(out, /^Program\.cs:1: builder\.Services\.AddScoped<ITokenProtector, TokenProtector>\(\);$/m);
  assert.match(out, /^Services\/TokenProtector\.cs:1: public class TokenProtector : ITokenProtector$/m);
  assert.match(out, /^Services\/Instagram\/InstagramService\.cs:1: /m);
  assert.doesNotMatch(out, /changed after the commit/, "the commit, not the working folder");
  assert.doesNotMatch(out, /package-lock/, "lock files are left out");
  assert.match(out, /^client\/src\/app\.ts:1: x{300}…$/m, "a long line is cut");
  assert.ok(out.endsWith("</grep-b0und>"));
});

test("grep takes a regular expression, a case switch and a folder", async () => {
  const regex = await grepAtCommit(repo, commit, { pattern: "AddScoped<I(Token|Instagram)", regex: true, path: "." }, options);
  assert.equal(regex.split("\n").filter((l) => l.startsWith("Program.cs:")).length, 2);
  const exact = await grepAtCommit(repo, commit, { pattern: "AddScoped<I(Token|Instagram)" }, options);
  assert.match(exact, /\(no matches\)/, "without regex the pattern is exact text");
  assert.match(await grepAtCommit(repo, commit, { pattern: "Add.coped" }, options), /\(no matches\)/, "a dot is a dot");
  const folder = await grepAtCommit(repo, commit, { pattern: "itokenprotector", ignoreCase: true, path: "Services/Instagram/" }, options);
  assert.match(folder, /path="Services\/Instagram"/);
  assert.deepEqual(folder.split("\n").filter((l) => l.includes(".cs:")).map((l) => l.slice(0, l.indexOf(":"))), ["Services/Instagram/InstagramService.cs"]);
});

test("grep answers bad requests with a sentence, and caps what it shows", async () => {
  assert.match(await grepAtCommit(repo, commit, { pattern: "(", regex: true }, options), /^The search failed: .*Check the pattern \(an extended regular expression\)\.$/);
  assert.equal(await grepAtCommit(repo, commit, { pattern: "x", path: "../outside" }, options), 'Cannot search "../outside": the path may not leave the repository or enter .git.');
  assert.match(await grepAtCommit(repo, commit, { pattern: "x", path: ":(exclude)Program.cs" }, options), /\(no matches\)/, "no pathspec magic");
  const capped = await grepAtCommit(repo, commit, { pattern: "TODO" }, options);
  assert.equal(capped.split("\n").filter((l) => l.startsWith("notes/many.txt:")).length, GREP_MATCHES_PER_FILE, "at most 20 lines per file");
  const small = await grepAtCommit(repo, commit, { pattern: "TODO" }, { maxBytes: 500, boundary: "b0und" });
  assert.ok(Buffer.byteLength(small) <= 500, `${Buffer.byteLength(small)} bytes`);
  assert.match(small, /more matching lines not shown, 20 in 1 file: narrow the pattern or give a folder\.\)$/);
});

test("list_files shows one folder: its files, and its subfolders with their file counts", async () => {
  assert.equal(
    await listFolderAtCommit(repo, commit, "Services", options),
    '<folder-b0und path="Services">\nInstagram/ (2 files)\nTokenProtector.cs\n</folder-b0und>',
  );
  assert.match(await listFolderAtCommit(repo, commit, undefined, options), /path="\."\>\nclient\/ \(2 files\)\nnotes\/ \(1 file\)\nServices\/ \(3 files\)\nProgram\.cs\n/);
  assert.match(await listFolderAtCommit(repo, commit, "Nowhere/", options), /no such folder/);
  assert.match(await listFolderAtCommit(repo, commit, "/etc", options), /must be relative/);
});

test("a long file list becomes a folder overview, as deep as fits", () => {
  const paths = [
    "README.md",
    ...Array.from({ length: 300 }, (_, i) => `ReelHub.Server/Controllers/C${i}Controller.cs`),
    ...Array.from({ length: 200 }, (_, i) => `ReelHub.Server/Services/Meta/S${i}.cs`),
    ...Array.from({ length: 400 }, (_, i) => `reelhub.client/src/app/f${i}.ts`),
  ];
  assert.equal(repoOverview(paths.slice(0, 3), 8000), paths.slice(0, 3).join("\n"), "a list that fits is shown whole");
  const overview = repoOverview(paths, 8000);
  assert.ok(Buffer.byteLength(overview) <= 8000 + 300);
  assert.match(overview, /^\(901 files: too many to list, so this is an overview/);
  assert.match(overview, /^ReelHub\.Server\/ \(500\)$/m);
  assert.match(overview, /^  Controllers\/ \(300\)$/m);
  assert.match(overview, /^    Meta\/ \(200\)$/m);
  assert.match(overview, /^README\.md$/m);
  assert.deepEqual(folderListing("a", ["a/x.ts", "a/b/y.ts", "a/b/z.ts"]), ["b/ (2 files)", "x.ts"]);
});

test("the tools say what they do and declare how large an answer can be", async () => {
  const [grep, list] = findTools(repo, commit, "b0und", 9000);
  assert.equal(grep!.name, "grep");
  assert.equal(grep!.maxResultBytes, 9000);
  assert.match(await grep!.run({ pattern: "Graph API", path: "Services" }), /^Services\/Instagram\/Client\.cs:1: \/\/ calls the Graph API$/m);
  assert.equal(list!.name, "list_files");
  assert.match(await list!.run({ path: "client/" }), /src\/ \(1 file\)\npackage-lock\.json/);
});
