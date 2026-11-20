import assert from "node:assert/strict";
import { test } from "node:test";
import { type ActivityLine, describeToolCall, reportingTools, toldLine } from "./activity.ts";
import type { ModelTool } from "./agent.ts";
import { editAnswer } from "./implementer.ts";

test("each tool call is said in plain words, from what was asked and what came back", () => {
  assert.equal(describeToolCall("read_file", { path: "ReelHub.Server/Program.cs", start_line: 340, end_line: 400 }, "<file-b>...</file-b>"), "Read ReelHub.Server/Program.cs (lines 340–400)");
  assert.equal(describeToolCall("read_file", { path: "a.cs" }, "<file-b>...</file-b>"), "Read a.cs");
  assert.equal(describeToolCall("read_file", { path: "nope.cs" }, 'Cannot read "nope.cs": there is no such file.'), "Could not read nope.cs");

  const found = '<grep-b pattern="ITokenProtector">\nA.cs:3: x ITokenProtector\nB.cs:9: y\n</grep-b>\n(10 more matching lines not shown, 12 in 4 files: narrow the pattern or give a folder.)';
  assert.equal(describeToolCall("grep", { pattern: "ITokenProtector", path: "ReelHub.Business" }, found), "Searched the code for “ITokenProtector” in ReelHub.Business: 12 matching lines");
  assert.equal(describeToolCall("grep", { pattern: "x" }, '<grep-b pattern="x">\nA.cs:1: x\n</grep-b>'), "Searched the code for “x”: 1 matching line");
  assert.equal(describeToolCall("grep", { pattern: "zz" }, '<grep-b pattern="zz">\n(no matches)\n</grep-b>'), "Searched the code for “zz”: no matches");
  assert.equal(describeToolCall("grep", { pattern: "(", regex: true }, "The search failed: bad. Check the pattern."), "Searched the code for “(”: the search failed");

  assert.equal(describeToolCall("list_files", { path: "ReelHub.Server" }, "<folder-b>...</folder-b>"), "Looked inside ReelHub.Server");
  assert.equal(describeToolCall("list_files", {}, "<folder-b>...</folder-b>"), "Looked inside the top folder");
  assert.equal(describeToolCall("search", { query: "Instagram webhook signature" }, "..."), "Searched the project index for “Instagram webhook signature”");
  assert.equal(describeToolCall("something_new", {}, ""), "Used something_new");
});

test("edits are said from the edit tools' own answers: made, made outside the spec, or refused with why", () => {
  const made = editAnswer({ ok: true, file: "src/WhatsApp.cs", kind: "create", lines: 40 });
  assert.equal(describeToolCall("create_file", { file: "src/WhatsApp.cs" }, made), "Created src/WhatsApp.cs");
  const outside = editAnswer({ ok: true, file: "Program.cs", kind: "change", lines: 900, outside: true });
  assert.equal(describeToolCall("edit_file", { file: "Program.cs" }, outside), "Changed Program.cs (outside the spec: it will need your OK)");
  const refused = editAnswer({ ok: false, file: ".env", reason: "it is an environment file, which may hold secrets" });
  assert.equal(describeToolCall("create_file", { file: ".env" }, refused), "Refused a new file .env: it is an environment file, which may hold secrets");
  const notInSpec = editAnswer({ ok: false, file: "a/Startup.cs", reason: "the spec does not allow this file" });
  assert.equal(describeToolCall("edit_file", { file: "a/Startup.cs" }, notInSpec), "Refused a change to a/Startup.cs: the spec does not allow this file");
});

test("what the model wrote is cut short and kept on one line", () => {
  const line = describeToolCall("grep", { pattern: `${"x".repeat(200)}\n<script>` }, '<grep-b pattern="x">\n(no matches)\n</grep-b>');
  assert.ok(line.length < 120, `${line.length} characters`);
  assert.doesNotMatch(line, /\n/);
  assert.match(line, /…”: no matches$/);
});

test("tools report each call once it has its answer, and are left as they are without a listener", async () => {
  const tool: ModelTool = { name: "list_files", description: "d", input: {}, run: async () => "<folder-b>\nsrc/ (3 files)\n</folder-b>" };
  assert.equal(reportingTools([tool], undefined)[0], tool);
  const heard: ActivityLine[] = [];
  const [wrapped] = reportingTools([tool], (line) => heard.push(line));
  assert.equal(await wrapped!.run({ path: "src" }), "<folder-b>\nsrc/ (3 files)\n</folder-b>", "the model gets the same answer");
  assert.deepEqual(heard, [{ text: "Looked inside src" }]);
  assert.deepEqual(toldLine("planner", "budget"), { text: "The planner was told to finish now: its money is nearly used up." });
  assert.deepEqual(toldLine("implementer", "tool limit"), { text: "The implementer was told to finish now: it has used all its tool calls." });
});
