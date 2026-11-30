import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  addUploadFiles,
  checkUploadPath,
  copyFromGitHub,
  finishUpload,
  isCopy,
  isInside,
  listFolders,
  parseGitHubRepo,
  pickFolderOnWindows,
  removeCopy,
  SourceError,
  startUpload,
  updateCopy,
  UPLOAD_FILE_MAX_BYTES,
} from "./project-sources.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "devcrew-sources-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("folders are listed only inside the projects folder, with which ones are git projects", async () => {
  const root = path.join(tmp, "root");
  for (const d of ["alpha/.git", "beta", "node_modules", ".hidden"]) mkdirSync(path.join(root, d), { recursive: true });
  const listed = await listFolders(root);
  assert.deepEqual(listed.folders.map((f) => [f.name, f.git]), [["alpha", true], ["beta", false]]);
  assert.equal(listed.parent, null);
  assert.equal((await listFolders(root, path.join(root, "beta"))).parent, path.resolve(root));
  await assert.rejects(listFolders(root, path.join(root, "..")), SourceError);
  await assert.rejects(listFolders(root, path.join(root, "beta", "..", "..")), SourceError);
  assert.equal(isInside(root, path.join(root, "a", "..", "..", "x")), false);
  assert.equal(isCopy(root, root), false);
  assert.equal(isCopy(root, path.join(root, "alpha")), true);
});

test("a GitHub repository is named by its link or owner/name, and nothing else", () => {
  assert.deepEqual(parseGitHubRepo("https://github.com/acme/shop"), { owner: "acme", repo: "shop" });
  assert.deepEqual(parseGitHubRepo("https://github.com/acme/shop.git"), { owner: "acme", repo: "shop" });
  assert.deepEqual(parseGitHubRepo(" acme/shop/ "), { owner: "acme", repo: "shop" });
  for (const bad of ["http://github.com/acme/shop", "https://gitlab.com/acme/shop", "acme", "../shop", "acme/shop/tree/main", "https://github.com/acme/../x", ".x/shop"]) {
    assert.throws(() => parseGitHubRepo(bad), SourceError, bad);
  }
});

test("copying from GitHub passes the read-only token to git only for that call, never in the link, and makes local branches", async () => {
  const calls: { args: string[]; cwd?: string }[] = [];
  const fake = async (program: string, args: string[], options: { cwd?: string } = {}) => {
    calls.push({ args, cwd: options.cwd });
    if (args.includes("clone")) mkdirSync(args.at(-1)!, { recursive: true });
    if (args[0] === "for-each-ref") return "HEAD\nmain\ndev\n";
    if (args[0] === "branch" && args[1] === "--show-current") return "main\n";
    return "";
  };
  const reposDir = path.join(tmp, "repos-gh");
  const dest = await copyFromGitHub({ reposDir, owner: "acme", repo: "shop", name: "shop", branch: "main", token: "github_pat_SECRET" }, fake);
  assert.equal(dest, path.join(reposDir, "shop"));
  const clone = calls[0]!.args;
  assert.ok(clone.includes("https://github.com/acme/shop.git"));
  assert.ok(clone.every((a) => !a.includes("github_pat_SECRET")), "the token is never there as it is");
  assert.ok(clone.some((a) => a.startsWith("http.https://github.com/.extraheader=AUTHORIZATION: basic ")));
  assert.deepEqual(calls.at(-1)!.args, ["branch", "--quiet", "--track", "dev", "origin/dev"]);
  await assert.rejects(copyFromGitHub({ reposDir, owner: "acme", repo: "shop", name: "shop" }, fake), /already exists/);
  await assert.rejects(copyFromGitHub({ reposDir, owner: "acme", repo: "shop", name: "../x" }, fake), SourceError);
  await assert.rejects(copyFromGitHub({ reposDir, owner: "acme", repo: "shop", name: "other", branch: "--upload-pack=x" }, fake), SourceError);
});

test("only DevCrew's own copies are updated or removed", async () => {
  const reposDir = path.join(tmp, "repos-rm");
  const mine = path.join(reposDir, "mine");
  const theirs = path.join(tmp, "their-project");
  mkdirSync(mine, { recursive: true });
  mkdirSync(theirs, { recursive: true });
  await assert.rejects(updateCopy({ reposDir, root: theirs }, async () => ""), SourceError);
  await assert.rejects(removeCopy(reposDir, theirs), SourceError);
  await assert.rejects(removeCopy(reposDir, reposDir), SourceError);
  assert.ok(existsSync(theirs));
  await removeCopy(reposDir, mine);
  assert.equal(existsSync(mine), false);
});

test("an upload refuses paths outside the project, packages, version control and secrets", () => {
  assert.equal(checkUploadPath("src/a.ts"), "src/a.ts");
  assert.equal(checkUploadPath("./README.md"), "README.md");
  for (const bad of ["../a.ts", "/etc/passwd", "src\\a.ts", "C:/x", "a//b", "node_modules/x/index.js", ".git/config", "src/bin/x.dll", ".env", "api/.env.production", "certs/server.key", "keys/id_rsa", ".npmrc"]) {
    assert.throws(() => checkUploadPath(bad), SourceError, bad);
  }
});

test("an uploaded folder becomes a git project with one commit, and uploading again replaces it", async () => {
  const reposDir = path.join(tmp, "repos-up");
  const id = await startUpload(reposDir);
  await addUploadFiles(reposDir, id, [{ path: "src/a.js", data: b64("const a = 1;\n") }, { path: "README.md", data: b64("# Shop\n") }]);
  await assert.rejects(addUploadFiles(reposDir, id, [{ path: "big.txt", data: Buffer.alloc(UPLOAD_FILE_MAX_BYTES + 1).toString("base64") }]), /over/);
  await assert.rejects(addUploadFiles(reposDir, "0000000000000000", [{ path: "a.js", data: b64("x") }]), /no such upload/);
  const dest = await finishUpload(reposDir, id, "shop");
  assert.equal(readFileSync(path.join(dest, "src", "a.js"), "utf8"), "const a = 1;\n");
  const log = () => execFileSync("git", ["log", "--format=%s"], { cwd: dest, encoding: "utf8" }).trim().split("\n");
  assert.equal(log().length, 1);
  // Again, without README.md: it is gone, and the history has a second commit.
  const again = await startUpload(reposDir);
  await addUploadFiles(reposDir, again, [{ path: "src/a.js", data: b64("const a = 2;\n") }]);
  await finishUpload(reposDir, again, "shop");
  assert.equal(readFileSync(path.join(dest, "src", "a.js"), "utf8"), "const a = 2;\n");
  assert.equal(existsSync(path.join(dest, "README.md")), false);
  assert.equal(log().length, 2);
  // A GitHub copy is never replaced by an upload.
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], { cwd: dest });
  const third = await startUpload(reposDir);
  await addUploadFiles(reposDir, third, [{ path: "a.js", data: b64("x") }]);
  await assert.rejects(finishUpload(reposDir, third, "shop"), /copy from GitHub/);
});

test("Windows' folder window: the folder chosen, or nothing when it was closed", async () => {
  let script = "";
  const chosen = await pickFolderOnWindows("C:\\Users\\O'Brien", async (_p, args) => ((script = args.at(-1)!), "C:\\code\\shop\r\n"));
  assert.equal(chosen, "C:\\code\\shop");
  assert.match(script, /SelectedPath = 'C:\\Users\\O''Brien'/);
  assert.equal(await pickFolderOnWindows("C:\\", async () => ""), null);
});

test("nothing the upload left behind is a project: the uploads folder holds only unfinished uploads", async () => {
  const reposDir = path.join(tmp, "repos-left");
  const id = await startUpload(reposDir);
  writeFileSync(path.join(reposDir, ".uploads", id, "a.js"), "x");
  await assert.rejects(removeCopy(reposDir, path.join(reposDir, ".uploads")), SourceError);
});
