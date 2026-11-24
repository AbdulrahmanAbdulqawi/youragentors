// The public homepage (site/, served by nginx at youragentors.com): checks that keep it as locked down as the
// screen, and keep its links and its image complete.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the homepage is served with a policy that allows no inline code and no other site's scripts", () => {
  const conf = read("site/nginx.conf");
  const csp = /add_header Content-Security-Policy "([^"]+)" always;/.exec(conf)?.[1];
  assert.ok(csp, "site/nginx.conf sets a Content-Security-Policy on every answer");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  for (const header of ["X-Content-Type-Options", "Referrer-Policy"]) {
    assert.match(conf, new RegExp(`add_header ${header} .+ always;`), header);
  }
});

test("the homepage has no inline script or style, which its policy would block", () => {
  const html = read("site/index.html");
  const scripts = html.match(/<script\b[^>]*>/g) ?? [];
  assert.ok(scripts.length > 0);
  for (const tag of scripts) assert.match(tag, /\ssrc="\/[\w.-]+"/, tag);
  assert.doesNotMatch(html, /<script\b[^>]*>[^<]+<\/script>/);
  assert.doesNotMatch(html, /\sstyle=|<style\b|\son[a-z]+=/i);
});

test("every file the homepage loads from its own site is copied into its image", () => {
  const html = read("site/index.html");
  const dockerfile = read("site/Dockerfile");
  const local = [...html.matchAll(/(?:src|href)="\/([\w.-]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(local.length >= 4, "finds the page's own files");
  for (const file of local) {
    assert.match(dockerfile, new RegExp(`(?:site|web)/${file.replaceAll(".", "\\.")}\\b`), `${file} is missing from site/Dockerfile`);
  }
});

test("team sign-in links go to the screen's own address", () => {
  const html = read("site/index.html");
  const signIns = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>Team sign-in<\/a>/g)].map((m) => m[1]);
  assert.ok(signIns.length >= 2, "finds the sign-in links");
  for (const href of signIns) assert.equal(href, "https://app.youragentors.com/");
  // An old link to one of the screen's pages on the bare domain goes on to the same page there.
  assert.match(read("site/site.js"), /location\.replace\(`https:\/\/app\.youragentors\.com\/\$\{location\.hash\}`\)/);
});
