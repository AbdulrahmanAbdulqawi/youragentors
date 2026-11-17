#!/usr/bin/env node
// Stores your Anthropic API key in .env without it ever appearing on screen,
// in your shell history, or in a chat.
//
//   node scripts/set-api-key.mjs                 ask for the key, save it, switch to API-key mode
//   node scripts/set-api-key.mjs --keep-mode     save the key but leave DEVCREW_AUTH as it is
//   node scripts/set-api-key.mjs --subscription  switch back to the Claude subscription (key stays saved)
//   node scripts/set-api-key.mjs --remove        delete the key from .env and switch to the subscription
//
// .env is git-ignored. This script only edits that file; it sends nothing anywhere.

import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const fileArg = args.indexOf("--file");
const envFile = fileArg >= 0 ? args[fileArg + 1] : ".env";

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** Read one line from the terminal without showing what is typed or pasted. */
function readHidden(prompt) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      // Piped input (used by the test): read it all, take the first line.
      let data = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk) => (data += chunk));
      stdin.on("end", () => resolve(data.split(/\r?\n/)[0] ?? ""));
      return;
    }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0003") {
          // Ctrl+C
          stdin.setRawMode(false);
          stdout.write("\nCancelled. Nothing was changed.\n");
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}

/** Set KEY=value in the file's text, replacing the line if it exists, appending if not. */
function setLine(text, key, value) {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, () => line);
  return `${text.replace(/\s*$/, "")}\n${line}\n`;
}

if (!existsSync(envFile)) {
  if (fileArg >= 0 || !existsSync(".env.example")) fail(`${envFile} does not exist.`);
  copyFileSync(".env.example", envFile);
  console.log(`Created ${envFile} from .env.example.`);
}
let text = readFileSync(envFile, "utf8");

if (flag("--subscription")) {
  writeFileSync(envFile, setLine(text, "DEVCREW_AUTH", "subscription"));
  console.log("Switched to DEVCREW_AUTH=subscription. The saved API key, if any, was left in place.");
  process.exit(0);
}

if (flag("--remove")) {
  text = setLine(text, "ANTHROPIC_API_KEY", "");
  writeFileSync(envFile, setLine(text, "DEVCREW_AUTH", "subscription"));
  console.log("Removed the API key from .env and switched to DEVCREW_AUTH=subscription.");
  process.exit(0);
}

const key = (await readHidden("Paste your Anthropic API key and press Enter (it will not be shown): ")).trim();
if (key === "") fail("no key entered. Nothing was changed.");
if (/\s/.test(key)) fail("the key contains spaces. Nothing was changed.");
if (!key.startsWith("sk-ant-")) {
  fail('that does not look like an Anthropic API key (it should start with "sk-ant-"). Nothing was changed.');
}
if (key.startsWith("sk-ant-oat")) {
  fail(
    "that is a Claude subscription token, not an API key. Put it in CLAUDE_CODE_OAUTH_TOKEN instead, " +
      "or create an API key at console.anthropic.com. Nothing was changed.",
  );
}

text = setLine(text, "ANTHROPIC_API_KEY", key);
if (!flag("--keep-mode")) text = setLine(text, "DEVCREW_AUTH", "api_key");
writeFileSync(envFile, text);

console.log(`Saved the key ending in …${key.slice(-4)} to ${envFile}.`);
console.log(
  flag("--keep-mode")
    ? "DEVCREW_AUTH was not changed."
    : "DEVCREW_AUTH is now api_key: questions are billed to this key from now on.",
);
console.log("Check it with:  node src/cli.ts config");
