// The screen in Arabic (web/i18n.js): every text the screen shows has its Arabic, every Arabic text belongs to a text
// the screen or the server still has, and the values in a sentence ({0}, {1}…) come through in both languages.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const root = path.join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

type I18n = {
  AR: Record<string, string>;
  COUNTS: Record<string, string[]>;
  LANG: string;
  t: (text: string, ...values: unknown[]) => string;
  tr: (text: string) => string;
  trServer: (text: string) => string;
  counted: (n: number, one: string, many?: string) => string;
  joined: (names: string[]) => string;
};

/** web/i18n.js as the browser runs it, in a page whose language is `lang`: what it defines, read back out. */
function load(lang: "ar" | "en"): I18n {
  const context = vm.createContext({
    localStorage: { getItem: () => lang, setItem: () => {} },
    navigator: { languages: ["en-GB"], language: "en-GB" },
    document: { documentElement: {} },
    location: { reload: () => {} },
  });
  vm.runInContext(`${read("web/i18n.js")}\n;globalThis.out = { AR, COUNTS, LANG, t, tr, trServer, counted, joined };`, context);
  return (context as { out: I18n }).out;
}

const ar = load("ar");
/** A text without the invisible marks that keep a value whole inside an Arabic line. */
const plain = (text: string) => text.replace(/[\u2066-\u2069]/g, "");
const en = load("en");

// The screen's code, without the Learn pages (written in Arabic, never looked up) and without its comments.
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ [A-Z].*$/gm, "");
const app = (() => {
  const source = withoutComments(read("web/app.js"));
  const start = source.indexOf("const learnPage =");
  const end = source.indexOf("function ledgerLayout(");
  assert.ok(start > 0 && end > start, "the Learn pages are found in web/app.js");
  return source.slice(0, start) + source.slice(end);
})();
const signIn = withoutComments(read("web/sign-in.js"));

/** The string literals in `source` passed straight to one of the functions named, as they would reach it. */
function literalsIn(source: string, call: RegExp): string[] {
  return [...source.matchAll(call)].map((m) => JSON.parse(`"${m[1]}"`) as string);
}

test("every text given to t() or tr() has its Arabic", () => {
  const keys = [
    ...literalsIn(app + signIn, /\bt\("((?:[^"\\]|\\.)*)"/g),
    ...literalsIn(app + signIn, /\btr\("((?:[^"\\]|\\.)*)"/g),
  ];
  assert.ok(keys.length > 150, `found ${keys.length} texts`);
  const missing = [...new Set(keys)].filter((key) => ar.AR[key.trim()] === undefined);
  assert.deepEqual(missing, []);
});

// Texts in the screen's code that are not words for a person (class names, keys, values sent to the server, code),
// or that stay English on purpose: number words only the English sentence uses, and a lesson's task, which is data
// for the crew.
const NOT_SHOWN = new Set([
  "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "From the review of a pull request.",
  "(prefers-color-scheme: dark)", "(max-width: 720px)", "use strict", "Escape", "POST", "Content-Type", "ArrowRight", "ArrowLeft", "en-GB", "en-US", "UTC", "dotnet test",
  "DEVCREW_MAX_USD_PER_MONTH", "noopener noreferrer", "old code", "changed code", "not ready", "already failing",
  "new failures", "cannot judge", "timed out", "could not run", "run yourself", "not affected", "not run",
  "plans and specs", "DevCrew's own tests", "devcrew", "yes", "Show the screen in English", "EN",
]);
const classList = (text: string) => /^[a-z0-9-]+( [a-z0-9-]+)*$/.test(text) && !/^[a-z]+( [a-z]+)+$/.test(text.replace(/-/g, "x"));

test("every sentence the screen writes has its Arabic", () => {
  // A literal that starts with a capital letter or holds a sentence, as the screen writes them; and every literal
  // given to h() as a child, which catches short lowercase words ("to decide", "free").
  const sentences = literalsIn(app, /"((?:[^"\\\n]|\\.)*)"/g)
    .map((s) => s.trim())
    .filter((s) => /^[A-Z(“↑]/.test(s) && /[a-z]{2}/.test(s) && !/^[A-Z_]+$/.test(s) && !/^[A-Za-z]+-[a-z-]+$/.test(s))
    .filter((s) => !/^(https?:|#|\/|\.|[A-Z][a-z]+[A-Z])/.test(s) && !NOT_SHOWN.has(s));
  const children = literalsIn(app, /\bh\("[a-z0-9]+", \{[^{}]*\}, "((?:[^"\\]|\\.)*)"\)/g).map((s) => s.trim()).filter((s) => /[a-z]{2}/.test(s));
  const missing = [...new Set([...sentences, ...children])].filter((s) => ar.AR[s] === undefined && !NOT_SHOWN.has(s) && !classList(s));
  assert.deepEqual(missing, []);
});

test("every word in the two HTML pages (the header, the sign-in page) has its Arabic", () => {
  const words = ["web/index.html", "web/sign-in.html"].flatMap((page) => {
    const html = read(page).replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<title>[\s\S]*?<\/title>/, "");
    return [
      ...[...html.matchAll(/>([^<>]+)</g)].map((m) => m[1]!),
      ...[...html.matchAll(/(?:aria-label|title|placeholder)="([^"]+)"/g)].map((m) => m[1]!),
    ];
  }).map((s) => s.trim()).filter((s) => /[a-z]{2}/.test(s) && s !== "Your Agentors" && s !== "×");
  assert.ok(words.length > 20, `found ${words.length} texts`);
  assert.deepEqual([...new Set(words)].filter((s) => ar.AR[s] === undefined), []);
});

test("every Arabic text belongs to a text the screen or the server still has", () => {
  // Where the English can be: the screen, its HTML, and the server files whose sentences reach the screen.
  const sources = [
    "web/app.js", "web/sign-in.js", "web/index.html", "web/sign-in.html",
    "src/web.ts", "src/project-sources.ts", "src/config.ts", "src/job-store.ts", "src/progress.ts", "src/plain-answer.ts",
    "src/person-money.ts", "src/github-sign-in.ts", "src/people.ts", "src/planner.ts", "src/next-steps.ts",
  ].map((file) => read(file).replace(/\\"/g, '"').replace(/&amp;/g, "&"));
  const unused = Object.keys(ar.AR).filter((key) => {
    // A text with values is found by its words between the values, in order.
    const parts = key.split(/\{\d+\}/).map((part) => part.trim()).filter((part) => /[A-Za-z]/.test(part));
    return !sources.some((source) => {
      let at = 0;
      for (const part of parts) {
        const found = source.indexOf(part, at);
        if (found < 0) return false;
        at = found + part.length;
      }
      return true;
    });
  });
  assert.deepEqual(unused, []);
});

test("an Arabic text keeps every value of its English text, and nothing else", () => {
  const holes = (text: string) => [...text.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(",");
  const wrong = Object.entries(ar.AR).filter(([key, value]) => holes(key) !== holes(value)).map(([key]) => key);
  assert.deepEqual(wrong, []);
  assert.ok(Object.values(ar.AR).every((value) => value.trim() !== ""), "no Arabic text is empty");
});

test("a sentence with values reads the same in English and comes out in Arabic", () => {
  assert.equal(en.t("Problem {0} of {1}", 2, 5), "Problem 2 of 5");
  assert.equal(ar.t("Problem {0} of {1}", 2, 5), "المشكلة \u20682\u2069 من \u20685\u2069");
  // A value that is itself one of the screen's words is shown in Arabic too; a name stays as it is.
  assert.equal(plain(ar.t("{0} · {1} · started {2}", "shop", "review", "today 10:00")), "shop · مراجعة · بدأ today 10:00");
  assert.equal(ar.tr("  Review "), "  المراجعة ");
  assert.equal(ar.tr("A title a reviewer wrote"), "A title a reviewer wrote");
  assert.equal(en.tr("Review"), "Review");
});

test("the server's sentences are known by their words, and the values in them stay as they came", () => {
  assert.equal(plain(ar.trServer("\"shop\" is missing.")), "«shop» ناقص.");
  assert.equal(plain(ar.trServer("DevCrew is busy (review of shop). Try again when it has finished.")), "الفريق مشغول (مراجعة في shop). حاول مرة أخرى عندما ينتهي.");
  // A sentence made of two known ones.
  assert.equal(
    plain(ar.trServer("The project is ready. Its test boxes are being built in the background (2); the Projects page shows how each one is doing.")),
    "المشروع جاهز. صناديق اختباره تُبنى في الخلفية (2)؛ وصفحة المشاريع تعرض حال كل واحد منها.",
  );
  assert.equal(
    plain(ar.trServer("The project is ready. Its tests were found (2), but they are not run: test boxes are turned off on this screen.")),
    "المشروع جاهز. وُجدت اختباراته (2)، لكنها لا تعمل: صناديق الاختبار مطفأة على هذه الشاشة.",
  );
  // A sentence it does not know stays English, even when a short text with values ("{0} of {1}") would fit it.
  assert.equal(ar.trServer("Part of the code"), "Part of the code");
  assert.equal(en.trServer("\"shop\" is missing."), "\"shop\" is missing.");
});

test("counts take Arabic's forms for one, two, a few and many", () => {
  assert.equal(ar.counted(1, "file"), "ملف واحد");
  assert.equal(ar.counted(2, "file"), "ملفان");
  assert.equal(ar.counted(7, "file"), "7 ملفات");
  assert.equal(ar.counted(23, "file"), "23 ملفًا");
  assert.equal(ar.counted(0, "file"), "0 ملف");
  assert.equal(ar.counted(100, "review"), "100 مراجعة");
  assert.equal(en.counted(1, "file"), "1 file");
  assert.equal(en.counted(3, "extra search", "extra searches"), "3 extra searches");
  assert.equal(ar.joined(["الأخطاء", "الأمان", "الاختبارات"]), "الأخطاء، الأمان والاختبارات");
  // Every noun the screen counts has its Arabic forms.
  const nouns = literalsIn(app, /\bplural\([^,()]+(?:\([^()]*\))?[^,()]*, "((?:[^"\\]|\\.)*)"/g);
  assert.ok(nouns.length > 15, `found ${nouns.length} counts`);
  assert.deepEqual([...new Set(nouns)].filter((noun) => ar.COUNTS[noun] === undefined), []);
});

test("both pages load the language first, in <head>, and the server serves it to both", () => {
  for (const [page, script] of [["web/index.html", "/app.js"], ["web/sign-in.html", "/sign-in.js"]] as const) {
    const html = read(page);
    const at = html.indexOf('<script src="/i18n.js"></script>');
    assert.ok(at > 0 && at < html.indexOf("</head>"), `${page} loads /i18n.js in <head>`);
    assert.ok(at < html.indexOf(`<script src="${script}">`), `${page} loads /i18n.js before ${script}`);
  }
  const server = read("src/web.ts");
  for (const list of ["const STATIC:", "const SIGN_IN_STATIC:"]) {
    const block = server.slice(server.indexOf(list), server.indexOf("};", server.indexOf(list)));
    assert.match(block, /"\/i18n\.js": \{ file: "i18n\.js"/, `${list} serves /i18n.js`);
  }
});

test("the page takes the saved language, else the browser's, and is right to left in Arabic", () => {
  const page = (saved: string | null, languages: string[]) => {
    const html: { lang?: string; dir?: string } = {};
    vm.runInContext(read("web/i18n.js"), vm.createContext({
      localStorage: { getItem: () => saved, setItem: () => {} },
      navigator: { languages, language: languages[0] },
      document: { documentElement: html },
      location: { reload: () => {} },
    }));
    return `${html.lang} ${html.dir}`;
  };
  assert.equal(page(null, ["ar-YE", "en"]), "ar rtl");
  assert.equal(page(null, ["en-GB", "ar"]), "en ltr");
  assert.equal(page("en", ["ar-SA"]), "en ltr");
  assert.equal(page("ar", ["en-US"]), "ar rtl");
});

test("an index job's last line with the project's way's sentence (W4) is all in Arabic", () => {
  const ready = "The project is ready. Its test boxes are being built in the background (2); the Projects page shows how each one is doing. Rules suggested for you to check: 11.";
  const refreshed = "Up to date: 3 files re-read, 192 unchanged. No new rules to read: nothing they depend on changed.";
  for (const line of [ready, refreshed]) assert.doesNotMatch(plain(ar.trServer(line)), /[A-Za-z]{3}/, line);
  assert.match(plain(ar.trServer(ready)), /قواعد مقترحة لتراجعها: 11\.$/);
  // Why a reading did not run is written by the server or by Claude's caps: it stays as it was written, after Arabic words.
  assert.match(plain(ar.trServer("The project is ready. Rules not read: Monthly budget cap reached.")), /^المشروع جاهز\. لم تُقرأ القواعد: Monthly budget cap reached\.$/);
  const withBoxes = "The project is ready. Its test boxes are being built in the background (2); the Projects page shows how each one is doing. Rules not read: Monthly budget cap reached.";
  assert.match(plain(ar.trServer(withBoxes)), /^المشروع جاهز\. صناديق اختباره .* لم تُقرأ القواعد: Monthly budget cap reached\.$/);
});
