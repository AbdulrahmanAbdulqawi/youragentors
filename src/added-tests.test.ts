// Mentor v2, item N4: "your turn" in any language.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { addedLines, addedTestCode, isTestFile, MAX_TEST_LINES, newTestOf } from "./added-tests.ts";
import type { CallModel } from "./agent.ts";
import { parseConfig } from "./config.ts";
import type { Db } from "./db.ts";
import { type ImplementRun, type LessonRunDeps, answer, startLesson } from "./lesson-run.ts";
import { loadPracticeBugs, PRACTICE_DIR, readFix } from "./practice.ts";
import type { Spec } from "./spec.ts";
import { newTests } from "./teacher-golden.ts";

test("test files are known by the usual names and folders of each language, and other files are not", () => {
  for (const file of [
    "test/booking.test.js",
    "src/cart.spec.ts",
    "web/app.test.mjs",
    "server/YemeniBreeze.Tests/RegistrationWaitlistTests.cs",
    "src/test/java/shop/CartTest.java",
    "cart/cart_test.go",
    "tests/test_cart.py",
    "shop/test_cart.py",
    "app/__tests__/Cart.tsx",
    "spec/cart_spec.rb",
    "Shop.Test/CartFixture.cs",
  ]) {
    assert.ok(isTestFile(file), `${file} is a test file`);
  }
  for (const file of ["src/booking.js", "src/contest.ts", "README.md", "server/YemeniBreeze.Api/Features/Registrations/RegistrationsEndpoints.cs", "specs/unknown-coupon.json", "src/latest.py", "testdata.json"]) {
    assert.ok(!isTestFile(file), `${file} is not a test file`);
  }
});

const CS_BASE = `public class RegistrationWaitlistTests
{
    [Fact]
    public async Task Full_event_puts_people_on_the_waitlist()
    {
        var response = await Register(full: true);
        Assert.Equal(RegistrationStatus.Waitlisted, response.Status);
    }
}
`;
const CS_NEW_TEST = `    [Fact]
    public async Task Registration_is_refused_once_the_event_day_is_over()
    {
        var response = await Register(daysFromToday: -1);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }`;
const CS_FIXED = CS_BASE.replace("    }\n}\n", `    }\n\n${CS_NEW_TEST}\n}\n`);

const TS_NEW = `import { describe, expect, it } from "vitest";
import { total } from "./cart";

describe("total", () => {
  it("charges the full price for an unknown code", () => {
    expect(total([], [], "NOPE")).toBe(100);
  });
});
`;

const PY_BASE = `from shop.cart import total


def test_known_code_gives_the_discount():
    assert total([], [{"code": "TEN", "off": 10}], "TEN") == 90
`;
const PY_FIXED = `${PY_BASE}

def test_unknown_code_charges_the_full_price():
    assert total([], [], "NOPE") == 100
`;

test("the test a change added: a C# method in an existing class, a new TypeScript file, a Python function", () => {
  assert.equal(addedTestCode(CS_BASE, CS_FIXED), CS_NEW_TEST, "the new C# test, and nothing of the old one");
  assert.equal(addedTestCode("", TS_NEW), TS_NEW.trimEnd(), "a new file is all new");
  assert.equal(addedTestCode(PY_BASE, PY_FIXED), 'def test_unknown_code_charges_the_full_price():\n    assert total([], [], "NOPE") == 100');
  // Windows line breaks in one of the two are not a change.
  assert.equal(addedTestCode(CS_BASE.replace(/\n/g, "\r\n"), CS_FIXED), CS_NEW_TEST);
  // A change that only takes lines away added no test; a very long one is cut.
  assert.equal(addedLines(PY_FIXED, PY_BASE), "");
  const long = Array.from({ length: 200 }, (_, i) => `    assert step(${i})`).join("\n");
  assert.equal(addedLines("", long).split("\n").length, MAX_TEST_LINES);
});

test("of several test files, the one that gained the most is the exercise; files that are not tests never are", () => {
  const picked = newTestOf([
    { file: "src/cart.py", base: "", fixed: "def helper():\n    return 1\n    # a lot of new code\n    # and more\n" },
    { file: "tests/test_cart.py", base: PY_BASE, fixed: PY_FIXED },
    { file: "tests/test_other.py", base: "x = 1\n", fixed: "x = 2\n" },
  ]);
  assert.match(picked, /def test_unknown_code_charges_the_full_price/);
  assert.equal(newTestOf([{ file: "src/cart.py", base: "", fixed: "def f():\n    return 1\n" }]), "", "no test file, no exercise");
});

test("the practice restaurant's three bugs give the same exercise as before", async () => {
  for (const bug of await loadPracticeBugs()) {
    const fix = await readFix(bug);
    const base = async (file: string) => readFile(path.join(PRACTICE_DIR, "restaurant", file), "utf8").catch(() => "");
    // Mentor v1's way: the first JavaScript test file with new `test(` blocks.
    let before = "";
    for (const [file, text] of fix) {
      if (!/(^|\/)test\/|\.test\.[cm]?js$/.test(file)) continue;
      before = newTests(await base(file), text);
      if (before !== "") break;
    }
    const changes = await Promise.all([...fix].map(async ([file, fixed]) => ({ file, base: await base(file), fixed })));
    assert.notEqual(before, "", `${bug.id} has a new test`);
    assert.equal(newTestOf(changes), before, `${bug.id}: the teacher is given the same test`);
  }
});

// Whole lessons, one per language: the teacher is asked for an exercise from that language's new test, or not at all.

/** A teacher that picks the assert line of whatever test it is given. */
const teacher: CallModel = async (request) => {
  const s = request.system;
  const usage = { inputTokens: 300, outputTokens: 80, costUsd: 0.01, apiDurationMs: 300 };
  if (s.includes("Make the exercise")) {
    const line = request.user.split(/\r?\n/).map((l) => l.trim()).find((l) => /^(Assert\.|assert |expect\()/.test(l))!;
    return { ...usage, text: JSON.stringify({ line, options: [line, `${line} // not this one`, "return;"], correct: 0 }) };
  }
  const text = s.includes("Explain the task")
    ? '{"explanation": "الموقع يقبل شي ما المفروض يقبله."}'
    : s.includes("guess where the problem is")
      ? '{"question": "وين المشكلة؟", "options": ["في الخادم", "في الزر", "في الإنترنت"], "correct": 0, "why": "شرح."}'
      : s.includes("Explain this stage")
        ? '{"explanation": "الفريق خلّص هذي الخطوة."}'
        : s.includes("checks the learner understood")
          ? '{"question": "وش غيّر الإصلاح؟", "options": ["صار يرفض", "الزر", "الإنترنت"], "correct": 0, "why": "شرح."}'
          : '{"explanation": "فكّر مرة ثانية."}';
  return { ...usage, text };
};

const spec: Spec = {
  ticket: "People can register for an event that is over.",
  goal: "Refuse a registration once the event's day is over.",
  files: ["src/**", "tests/**", "server/**"],
  checks: [{ id: "a-test", file: "src/x", pattern: "x", must: "match", why: "a test" }],
  forYou: [],
};

async function lessonWith(files: Map<string, string>, bases: Record<string, string>) {
  const kinds: string[] = [];
  const watching: CallModel = async (request) => {
    kinds.push(request.system.includes("Make the exercise") ? "exercise" : "other");
    return teacher(request);
  };
  const config = parseConfig({ ANTHROPIC_API_KEY: "sk-ant-test-000000001234" });
  const db = { query: async (sql: string) => (sql.includes("SUM(cost_usd)") ? { rows: [{ spent: 0 }] } : { rows: [], rowCount: 0 }) } as unknown as Db;
  const run: ImplementRun = { status: "ready", headline: "Ready.", reasons: [], patch: "+", files, review: "No problems found.", costUsd: 0.2 };
  const deps: LessonRunDeps = {
    teach: { db, config, callModel: watching, order: (n) => [...Array(n).keys()] },
    bugs: [],
    copy: async () => {
      throw new Error("no copy");
    },
    readBase: async (_root, _base, file) => bases[file],
    implement: async () => run,
    save: async () => {},
    now: () => "2026-11-26T12:00:00.000Z",
  };
  const source = { project: "shop", branch: "main", ticket: spec.ticket, root: "/shop", baseCommit: "base" };
  const { record, done } = await startLesson(deps, { id: "00000000000d", learner: "Salem", level: "junior", project: { source, spec } });
  await answer(deps, record, { kind: "guess", picked: 0 });
  await done;
  return { lesson: record.lesson, exerciseCalls: kinds.filter((k) => k === "exercise").length };
}

test("a C#, a TypeScript and a Python change each give the learner a 'your turn' with the new test's line hidden", async () => {
  const cases: [string, Map<string, string>, Record<string, string>, string][] = [
    ["C#", new Map([["server/YemeniBreeze.Api/Registrations.cs", "// fixed\n"], ["server/YemeniBreeze.Tests/RegistrationWaitlistTests.cs", CS_FIXED]]), { "server/YemeniBreeze.Tests/RegistrationWaitlistTests.cs": CS_BASE }, "Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);"],
    ["TypeScript", new Map([["src/cart.ts", "export const total = () => 100;\n"], ["src/cart.spec.ts", TS_NEW]]), {}, 'expect(total([], [], "NOPE")).toBe(100);'],
    ["Python", new Map([["shop/cart.py", "def total(): return 100\n"], ["tests/test_cart.py", PY_FIXED]]), { "tests/test_cart.py": PY_BASE }, 'assert total([], [], "NOPE") == 100'],
  ];
  for (const [language, files, bases, hidden] of cases) {
    const { lesson, exerciseCalls } = await lessonWith(files, bases);
    assert.equal(lesson.state, "your-turn", `${language}: the learner gets their turn`);
    assert.equal(exerciseCalls, 1);
    assert.equal(lesson.exercise!.options[lesson.exercise!.correct], hidden, `${language}: the hidden line is the new test's check`);
    assert.ok(!lesson.exercise!.code.includes(hidden), `${language}: and it is hidden in the code shown`);
  }
});

test("a change that adds no test gives no exercise: the lesson goes straight to the understanding question", async () => {
  const { lesson, exerciseCalls } = await lessonWith(new Map([["server/YemeniBreeze.Api/Registrations.cs", "// fixed\n"]]), {});
  assert.equal(lesson.state, "checking");
  assert.equal(lesson.exercise, undefined);
  assert.equal(exerciseCalls, 0, "the teacher is not even asked");
});

test("a test file changed in two places gives only what was added: never a line the change left alone", () => {
  // As on yemenbreeze (2026-11-27): a date fixed in the helper at the top, and a new test added at the bottom.
  const base = [
    "public class RegistrationWaitlistTests",
    "{",
    "    private Task<string> CreateEventAsync() => Seed(new DateOnly(2026, 12, 1));",
    "",
    "    [Fact]",
    "    public async Task Waitlists_When_Full()",
    "    {",
    "        var result = await Register();",
    '        Assert.Equal("Waitlisted", result!.Status);',
    "    }",
    "}",
  ].join("\n");
  const fixed = [
    "public class RegistrationWaitlistTests",
    "{",
    "    private Task<string> CreateEventAsync() => Seed(Today().AddDays(30));",
    "",
    "    [Fact]",
    "    public async Task Waitlists_When_Full()",
    "    {",
    "        var result = await Register();",
    '        Assert.Equal("Waitlisted", result!.Status);',
    "    }",
    "",
    "    [Fact]",
    "    public async Task Rejects_Past_Event()",
    "    {",
    "        var response = await RegisterFor(Today().AddDays(-1));",
    "        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);",
    "    }",
    "}",
  ].join("\n");
  const added = addedLines(base, fixed);
  assert.match(added, /Rejects_Past_Event/);
  assert.match(added, /HttpStatusCode\.BadRequest/);
  assert.doesNotMatch(added, /Waitlisted|Waitlists_When_Full|CreateEventAsync/, "nothing the change left alone, and not the smaller change");
  // A new file is still all of it.
  assert.equal(addedLines("", fixed), fixed.split("\n").slice(0, MAX_TEST_LINES).join("\n"));
});
