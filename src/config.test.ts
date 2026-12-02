import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  adjustableSettings,
  ConfigError,
  KeyError,
  editEnvText,
  keySettings,
  parseConfig,
  redactConfig,
  requireCredentials,
  updateKey,
  updateSettings,
} from "./config.ts";

const key = "sk-ant-test-0000000000001234";

test("applies defaults when only the API key is set", () => {
  const config = parseConfig({ ANTHROPIC_API_KEY: key });
  assert.equal(config.model, "claude-opus-5-5");
  assert.deepEqual(config.budget, { maxUsdPerRun: 0.5, maxUsdPerMonth: 20, maxUsdPerReview: 2, maxUsdPerImplement: 3, maxUsdPerPlan: 8, maxUsdPerLesson: 1, maxUsdPerProjectLesson: 5, maxUsdPerConventions: 0.3, maxUsdPerPersonMonth: 5 });
  assert.equal(config.databaseUrl, "postgres://devcrew:devcrew@localhost:5434/devcrew");
  assert.equal(config.langfuse, undefined);
  assert.deepEqual(config.retrieval, { topK: 10, minSimilarity: 0.8, maxSearches: 3 });
  assert.deepEqual(config.review, {
    minConfidence: 0.5,
    models: { correctness: "claude-opus-5-5", security: "claude-opus-5-5", tests: "claude-opus-5-5" },
  });
  assert.deepEqual(config.embedding, {
    model: "Xenova/multilingual-e5-small",
    cacheDir: ".cache/models",
  });
});

test("reads overrides and treats empty values as unset", () => {
  const config = parseConfig({
    ANTHROPIC_API_KEY: key,
    DEVCREW_MODEL: "claude-haiku-5-5",
    DEVCREW_MAX_USD_PER_RUN: "0.10",
    DEVCREW_MAX_USD_PER_MONTH: "",
    LANGFUSE_HOST: "",
  });
  assert.equal(config.model, "claude-haiku-5-5");
  assert.equal(config.budget.maxUsdPerRun, 0.1);
  assert.equal(config.budget.maxUsdPerMonth, 20);
  assert.equal(config.langfuse, undefined);
});

test("each reviewer can have its own model; unset or empty means DEVCREW_MODEL", () => {
  const config = parseConfig({
    DEVCREW_MODEL: "claude-opus-5-5",
    DEVCREW_REVIEW_MODEL_SECURITY: " claude-sonnet-5-5 ",
    DEVCREW_REVIEW_MODEL_TESTS: "claude-haiku-5-5",
    DEVCREW_REVIEW_MODEL_CORRECTNESS: "",
  });
  assert.deepEqual(config.review.models, { correctness: "claude-opus-5-5", security: "claude-sonnet-5-5", tests: "claude-haiku-5-5" });
  assert.deepEqual(parseConfig({ DEVCREW_MODEL: "claude-sonnet-5-5" }).review.models, {
    correctness: "claude-sonnet-5-5",
    security: "claude-sonnet-5-5",
    tests: "claude-sonnet-5-5",
  });
});

test("the API key is optional to load but required to call Claude", () => {
  const config = parseConfig({});
  assert.deepEqual(config.auth, { mode: "api_key", apiKey: undefined });
  assert.throws(() => requireCredentials(config), (e: unknown) => {
    assert.ok(e instanceof ConfigError);
    assert.match(e.message, /ANTHROPIC_API_KEY \(or DEVCREW_ANTHROPIC_API_KEY\) is required/);
    return true;
  });
  assert.deepEqual(requireCredentials(parseConfig({ ANTHROPIC_API_KEY: key })), {
    mode: "api_key",
    apiKey: key,
  });
});

test("the key can come under DevCrew's own name, which wins, and is masked like the other", () => {
  const own = "sk-ant-test-0000000000009999";
  assert.deepEqual(requireCredentials(parseConfig({ DEVCREW_ANTHROPIC_API_KEY: own })), { mode: "api_key", apiKey: own });
  assert.deepEqual(requireCredentials(parseConfig({ ANTHROPIC_API_KEY: key, DEVCREW_ANTHROPIC_API_KEY: own })), {
    mode: "api_key",
    apiKey: own,
  });
  const shown = JSON.stringify(redactConfig(parseConfig({ DEVCREW_ANTHROPIC_API_KEY: own })));
  assert.ok(!shown.includes(own), "the key is never printed");
  assert.match(shown, /…9999/);
});

test("subscription mode is opt-in and never carries the API key", () => {
  // A token alone does not switch modes: the default stays api_key.
  assert.equal(parseConfig({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-000000005678" }).auth.mode, "api_key");

  const withToken = parseConfig({
    DEVCREW_AUTH: "subscription",
    ANTHROPIC_API_KEY: key,
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-000000005678",
  });
  assert.deepEqual(requireCredentials(withToken), {
    mode: "subscription",
    oauthToken: "sk-ant-oat-000000005678",
  });
  const printed = JSON.stringify(redactConfig(withToken));
  assert.ok(!printed.includes("sk-ant-oat-000000005678") && !printed.includes(key));

  // Without a token it falls back to the machine's Claude Code login.
  assert.deepEqual(requireCredentials(parseConfig({ DEVCREW_AUTH: "subscription" })), {
    mode: "subscription",
    oauthToken: undefined,
  });
  assert.throws(() => parseConfig({ DEVCREW_AUTH: "oauth" }), /DEVCREW_AUTH must be/);
});

test("rejects budget caps that are not positive numbers", () => {
  for (const bad of ["abc", "0", "-1"]) {
    assert.throws(
      () => parseConfig({ ANTHROPIC_API_KEY: key, DEVCREW_MAX_USD_PER_RUN: bad }),
      /DEVCREW_MAX_USD_PER_RUN/,
      `expected "${bad}" to be rejected`,
    );
  }
});

test("rejects a per-run cap above the monthly cap", () => {
  assert.throws(
    () =>
      parseConfig({
        ANTHROPIC_API_KEY: key,
        DEVCREW_MAX_USD_PER_RUN: "30",
        DEVCREW_MAX_USD_PER_MONTH: "20",
      }),
    /cannot be larger than/,
  );
});

test("a lesson on your own project has its own cap: $5.00 unless set, and never above the monthly cap", () => {
  assert.equal(parseConfig({ ANTHROPIC_API_KEY: key }).budget.maxUsdPerProjectLesson, 5);
  assert.equal(parseConfig({ ANTHROPIC_API_KEY: key, DEVCREW_MAX_USD_PER_PROJECT_LESSON: "3.5" }).budget.maxUsdPerProjectLesson, 3.5);
  assert.throws(
    () => parseConfig({ ANTHROPIC_API_KEY: key, DEVCREW_MAX_USD_PER_PROJECT_LESSON: "30", DEVCREW_MAX_USD_PER_MONTH: "20" }),
    /DEVCREW_MAX_USD_PER_PROJECT_LESSON cannot be larger than DEVCREW_MAX_USD_PER_MONTH/,
  );
  assert.throws(() => parseConfig({ ANTHROPIC_API_KEY: key, DEVCREW_MAX_USD_PER_PROJECT_LESSON: "0" }), /DEVCREW_MAX_USD_PER_PROJECT_LESSON/);
});

test("rejects a half-configured Langfuse", () => {
  assert.throws(
    () => parseConfig({ ANTHROPIC_API_KEY: key, LANGFUSE_HOST: "http://localhost:3000" }),
    /or none of them/,
  );
});

test("a public address for the screen needs a password, and the address must be bare", () => {
  const password = "correct horse battery";
  const behindProxy = parseConfig({ DEVCREW_WEB_PUBLIC_URL: "https://DevCrew.Example.com/", DEVCREW_WEB_PASSWORD: password });
  assert.equal(behindProxy.web.publicUrl, "https://devcrew.example.com");
  assert.equal(behindProxy.web.password, password);
  assert.deepEqual(parseConfig({}).web, { host: "127.0.0.1", port: 4400, publicUrl: undefined, password: undefined });
  // The mistake this stops: a public address that anyone can use.
  assert.throws(() => parseConfig({ DEVCREW_WEB_PUBLIC_URL: "https://devcrew.example.com" }), /DEVCREW_WEB_PASSWORD must be set too/);
  assert.throws(() => parseConfig({ DEVCREW_WEB_PUBLIC_URL: "https://devcrew.example.com", DEVCREW_WEB_PASSWORD: "short" }), /at least 12/);
  for (const address of ["devcrew.example.com", "ftp://devcrew.example.com", "https://devcrew.example.com/screen", "https://a:b@devcrew.example.com"]) {
    assert.throws(() => parseConfig({ DEVCREW_WEB_PUBLIC_URL: address, DEVCREW_WEB_PASSWORD: password }), /nothing after the name/, address);
  }
  // A password alone is allowed: a screen published on a port with no proxy in front.
  assert.equal(parseConfig({ DEVCREW_WEB_PASSWORD: password }).web.password, password);
});

// Made-up App values for the tests below (decision D19); none of them is a real secret.
const appSecret = "0123456789abcdef0123456789abcdef0fake5678";
const appKey = Buffer.alloc(32, 7).toString("base64");
const app = {
  DEVCREW_GITHUB_APP_CLIENT_ID: "Iv23liFAKEclient01",
  DEVCREW_GITHUB_APP_CLIENT_SECRET: appSecret,
  DEVCREW_GITHUB_APP_SLUG: "your-agentors",
  DEVCREW_TOKEN_KEY: appKey,
};
const online = { DEVCREW_WEB_PUBLIC_URL: "https://app.youragentors.com", DEVCREW_WEB_PASSWORD: "correct horse battery" };

test("sign in with GitHub is off unless all four App values are set, and then needs the password and an https address or the loopback", () => {
  assert.equal(parseConfig(online).githubApp, undefined);
  assert.deepEqual(parseConfig({ ...online, ...app }).githubApp, {
    clientId: "Iv23liFAKEclient01",
    clientSecret: appSecret,
    slug: "your-agentors",
    tokenKey: appKey,
  });
  // On this computer, to try it: the loopback address, with the password.
  assert.equal(parseConfig({ ...app, DEVCREW_WEB_PASSWORD: online.DEVCREW_WEB_PASSWORD }).githubApp?.slug, "your-agentors");

  // Some set and not the others: refused, naming what is missing, never repeating a value.
  for (const left of Object.keys(app)) {
    const some = { ...online, ...app, [left]: "" };
    assert.throws(
      () => parseConfig(some),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, new RegExp(`all of .*or none of them\\. Missing: ${left}`));
        assert.ok(!error.message.includes(appSecret) && !error.message.includes(appKey), "no secret in the message");
        return true;
      },
      left,
    );
  }
  // The owner's way in must stay: no GitHub sign-in without the password.
  assert.throws(() => parseConfig({ ...app }), /DEVCREW_WEB_PASSWORD must be set too: it is the owner's way in/);
  // GitHub sends the browser back only to an https address, or to this computer.
  assert.throws(() => parseConfig({ ...app, ...online, DEVCREW_WEB_PUBLIC_URL: "http://app.youragentors.com" }), /needs DEVCREW_WEB_PUBLIC_URL to be an https address/);
  assert.throws(
    () => parseConfig({ ...app, DEVCREW_WEB_PASSWORD: online.DEVCREW_WEB_PASSWORD, DEVCREW_WEB_HOST: "0.0.0.0" }),
    /or, to try it on this computer, the screen on the loopback address/,
  );
});

test("the App's values are checked: the client ID, the slug, and a token key of exactly 32 bytes", () => {
  const withKey = (key: string) => () => parseConfig({ ...online, ...app, DEVCREW_TOKEN_KEY: key });
  for (const key of [
    Buffer.alloc(31, 7).toString("base64"),
    Buffer.alloc(33, 7).toString("base64"),
    Buffer.alloc(32, 7).toString("base64url"),
    Buffer.alloc(32, 7).toString("hex"),
    `${appKey.slice(0, 42)}B=`, // 44 characters, but not how base64 writes 32 bytes
    "correct horse battery staple and more words",
  ]) {
    assert.throws(withKey(key), (error: unknown) => {
      assert.match(String(error), /DEVCREW_TOKEN_KEY must be 32 random bytes in base64/);
      assert.ok(!String(error).includes(key), "the key is never repeated");
      return true;
    }, key);
  }
  assert.throws(() => parseConfig({ ...online, ...app, DEVCREW_GITHUB_APP_SLUG: "Your Agentors" }), /DEVCREW_GITHUB_APP_SLUG must be the App's name/);
  assert.throws(() => parseConfig({ ...online, ...app, DEVCREW_GITHUB_APP_SLUG: "your-agentors/" }), /DEVCREW_GITHUB_APP_SLUG must be the App's name/);
  assert.throws(() => parseConfig({ ...online, ...app, DEVCREW_GITHUB_APP_CLIENT_ID: "Iv23li FAKE" }), /DEVCREW_GITHUB_APP_CLIENT_ID must be the Client ID/);
});

test("a person's monthly cap: $5.00 unless set, and with GitHub sign-in on never above half of the month", () => {
  assert.equal(parseConfig({}).budget.maxUsdPerPersonMonth, 5);
  assert.equal(parseConfig({ DEVCREW_MAX_USD_PER_PERSON_MONTH: "2.5" }).budget.maxUsdPerPersonMonth, 2.5);
  assert.throws(() => parseConfig({ DEVCREW_MAX_USD_PER_PERSON_MONTH: "0" }), /DEVCREW_MAX_USD_PER_PERSON_MONTH must be greater than 0/);
  // Everyone but the owner shares half of the month (D19), so one person cannot have more than that half.
  assert.equal(parseConfig({ ...online, ...app, DEVCREW_MAX_USD_PER_MONTH: "10" }).budget.maxUsdPerPersonMonth, 5);
  assert.throws(
    () => parseConfig({ ...online, ...app, DEVCREW_MAX_USD_PER_MONTH: "8" }),
    /DEVCREW_MAX_USD_PER_PERSON_MONTH cannot be larger than half of DEVCREW_MAX_USD_PER_MONTH/,
  );
  // Without GitHub sign-in nobody else spends, so a small month stays allowed with the default.
  assert.equal(parseConfig({ DEVCREW_MAX_USD_PER_MONTH: "6" }).budget.maxUsdPerMonth, 6);
});

test("test boxes are on unless set off, except on the online screen, which has Docker only when it says so", () => {
  const online = { DEVCREW_WEB_PUBLIC_URL: "https://devcrew.example.com", DEVCREW_WEB_PASSWORD: "correct horse battery" };
  assert.equal(parseConfig({}).sandbox.boxes, true);
  assert.equal(parseConfig({ DEVCREW_TEST_BOXES: "off" }).sandbox.boxes, false);
  assert.equal(parseConfig(online).sandbox.boxes, false);
  assert.equal(parseConfig({ ...online, DEVCREW_TEST_BOXES: "on" }).sandbox.boxes, true, "docker-compose.coolify.yml gives it its own Docker");
  assert.equal(parseConfig({ ...online, DEVCREW_TEST_BOXES: "" }).sandbox.boxes, false, "empty is unset");
  assert.throws(() => parseConfig({ DEVCREW_TEST_BOXES: "yes" }), /DEVCREW_TEST_BOXES must be "on" or "off"/);
  // The memory all test runs share: what Docker reports unless set (the online screen's capped Docker sets it).
  assert.equal(parseConfig({}).sandbox.totalMemoryMb, undefined);
  assert.equal(parseConfig({ DEVCREW_SANDBOX_TOTAL_MEMORY_MB: "5120" }).sandbox.totalMemoryMb, 5120);
  assert.throws(() => parseConfig({ DEVCREW_SANDBOX_TOTAL_MEMORY_MB: "512" }), /between 1024 and 262144/);
});

test("reports every problem at once", () => {
  assert.throws(
    () => parseConfig({ DEVCREW_MAX_USD_PER_RUN: "abc", DATABASE_URL: "mysql://x" }),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /DEVCREW_MAX_USD_PER_RUN/);
      assert.match(e.message, /DATABASE_URL/);
      return true;
    },
  );
});

test("redaction never prints secrets", () => {
  const config = parseConfig({
    ANTHROPIC_API_KEY: key,
    DATABASE_URL: "postgres://devcrew:hunter2@db:5432/devcrew",
    LANGFUSE_HOST: "http://localhost:3000",
    LANGFUSE_PUBLIC_KEY: "pk-lf-public",
    LANGFUSE_SECRET_KEY: "sk-lf-secret-abcdefgh",
    DEVCREW_WEB_PUBLIC_URL: "https://devcrew.example.com",
    DEVCREW_WEB_PASSWORD: "screen-password-9876",
  });
  const printed = JSON.stringify(redactConfig(config));
  assert.ok(!printed.includes(key));
  assert.ok(!printed.includes("hunter2"));
  assert.ok(!printed.includes("sk-lf-secret-abcdefgh"));
  assert.ok(!printed.includes("9876"), "not even the end of the screen's password");
  assert.match(printed, /…1234/);
  assert.match(printed, /set \(never shown\)/);
  assert.match(printed, /not set up \(no sign-in with GitHub\)/);

  // The GitHub App (D19): its client secret masked, its token key never shown at all; the public client ID shown.
  const withApp = JSON.stringify(redactConfig(parseConfig({ ...online, ...app })));
  assert.ok(!withApp.includes(appSecret), "the client secret is never printed");
  assert.ok(!withApp.includes(appKey) && !withApp.includes(appKey.slice(-5, -1)), "no part of the token key is printed");
  assert.match(withApp, /…5678/);
  assert.match(withApp, /"tokenKey":"set \(never shown\)"/);
  assert.match(withApp, /Iv23liFAKEclient01/);
});

test("editing .env sets, replaces and removes only the named keys", () => {
  const text = "# Budget\r\nANTHROPIC_API_KEY=sk-secret\r\nDEVCREW_MAX_USD_PER_MONTH=50\r\nexport DEVCREW_MAX_USD_PER_RUN=0.5\r\n";
  const edited = editEnvText(text, { DEVCREW_MAX_USD_PER_MONTH: 80, DEVCREW_MAX_USD_PER_RUN: null, DEVCREW_MAX_USD_PER_REVIEW: 3 });
  assert.equal(
    edited,
    "# Budget\r\nANTHROPIC_API_KEY=sk-secret\r\nDEVCREW_MAX_USD_PER_MONTH=80\r\nDEVCREW_MAX_USD_PER_REVIEW=3\r\n",
    "comments, secrets and line endings are kept; the new key goes before the final newline",
  );
  assert.equal(editEnvText("", { DEVCREW_MAX_USD_PER_MONTH: 30 }), "DEVCREW_MAX_USD_PER_MONTH=30");
  // A key whose name only starts the same is a different key.
  assert.equal(editEnvText("DEVCREW_MAX_USD_PER_MONTHLY=1\n", { DEVCREW_MAX_USD_PER_MONTH: null }), "DEVCREW_MAX_USD_PER_MONTHLY=1\n");
});

test("settings are saved to .env only when valid, and a reset brings back the default", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-settings-"));
  const file = path.join(dir, ".env");
  try {
    writeFileSync(file, "ANTHROPIC_API_KEY=sk-secret\nDEVCREW_MAX_USD_PER_MONTH=50\n");
    const started = {};
    const month = (views: ReturnType<typeof adjustableSettings>) => views.find((s) => s.key === "DEVCREW_MAX_USD_PER_MONTH")!;

    assert.deepEqual(
      [month(adjustableSettings(file, started)).value, month(adjustableSettings(file, started)).default, month(adjustableSettings(file, started)).source],
      [50, 20, "file"],
    );
    const raised = updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: 120, DEVCREW_MAX_USD_PER_REVIEW: 4 }, started);
    assert.equal(month(raised).value, 120);
    assert.match(readFileSync(file, "utf8"), /^ANTHROPIC_API_KEY=sk-secret\nDEVCREW_MAX_USD_PER_MONTH=120\nDEVCREW_MAX_USD_PER_REVIEW=4\n$/);

    const before = readFileSync(file, "utf8");
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: 5000 }, started), /between 1 and 500/);
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: "80" }, started), /between 1 and 500/);
    assert.throws(() => updateSettings(file, { ANTHROPIC_API_KEY: 1 }, started), /cannot be changed from the screen/);
    // Valid alone, but a review limit above the monthly one is not.
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: 3 }, started), /DEVCREW_MAX_USD_PER_REVIEW cannot be larger/);
    assert.equal(readFileSync(file, "utf8"), before, "a refused change writes nothing");

    // The per-change (implement) limit is on the screen too, so a big feature's budget is not hidden in .env.
    const perChange = (views: ReturnType<typeof adjustableSettings>) => views.find((s) => s.key === "DEVCREW_MAX_USD_PER_IMPLEMENT")!;
    assert.deepEqual([perChange(adjustableSettings(file, started)).value, perChange(adjustableSettings(file, started)).default], [3, 3]);
    assert.equal(perChange(updateSettings(file, { DEVCREW_MAX_USD_PER_IMPLEMENT: 6 }, started)).value, 6);
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_IMPLEMENT: 300 }, started), /between 0.5 and 30/);
    updateSettings(file, { DEVCREW_MAX_USD_PER_IMPLEMENT: null }, started);

    // The limit for a lesson on your own project (Mentor v2, N5) is on the screen beside the others.
    const projectLesson = (views: ReturnType<typeof adjustableSettings>) => views.find((s) => s.key === "DEVCREW_MAX_USD_PER_PROJECT_LESSON")!;
    assert.deepEqual([projectLesson(adjustableSettings(file, started)).value, projectLesson(adjustableSettings(file, started)).default], [5, 5]);
    assert.equal(projectLesson(updateSettings(file, { DEVCREW_MAX_USD_PER_PROJECT_LESSON: 4 }, started)).value, 4);
    assert.match(readFileSync(file, "utf8"), /^DEVCREW_MAX_USD_PER_PROJECT_LESSON=4$/m);
    const kept = readFileSync(file, "utf8");
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_PROJECT_LESSON: 25 }, started), /between 0.5 and 20/);
    // Valid alone, but above the monthly limit it is refused, and nothing is written.
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: 3.5 }, started), /DEVCREW_MAX_USD_PER_PROJECT_LESSON cannot be larger/);
    assert.equal(readFileSync(file, "utf8"), kept);
    updateSettings(file, { DEVCREW_MAX_USD_PER_PROJECT_LESSON: null }, started);

    const reset = updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: null, DEVCREW_MAX_USD_PER_REVIEW: null }, started);
    assert.deepEqual([month(reset).value, month(reset).source], [20, "default"]);
    assert.equal(readFileSync(file, "utf8"), "ANTHROPIC_API_KEY=sk-secret\n");

    // A value from the shell wins over .env and is locked.
    const fromShell = { DEVCREW_MAX_USD_PER_MONTH: "40" };
    assert.deepEqual([month(adjustableSettings(file, fromShell)).value, month(adjustableSettings(file, fromShell)).source], [40, "environment"]);
    assert.throws(() => updateSettings(file, { DEVCREW_MAX_USD_PER_MONTH: 60 }, fromShell), /set outside .env/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keys are saved write-only: set, replaced and removed in .env, never shown back but for their last four characters", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devcrew-keys-"));
  const file = path.join(dir, ".env");
  const token = "github_pat_11AAAAAAA0secretsecretsecretWXYZ";
  try {
    writeFileSync(file, "# DevCrew\nDEVCREW_AUTH=subscription\nDEVCREW_MAX_USD_PER_MONTH=50\n");
    const started = {};
    const github = (views: ReturnType<typeof keySettings>) => views.keys.find((k) => k.key === "DEVCREW_GITHUB_TOKEN")!;
    assert.equal(keySettings(file, started).auth, "subscription");
    assert.deepEqual([github(keySettings(file, started)).set, github(keySettings(file, started)).source], [false, "none"]);

    const saved = updateKey(file, "DEVCREW_GITHUB_TOKEN", `  ${token}  `, started);
    assert.deepEqual([github(saved).set, github(saved).shown, github(saved).source], [true, "…WXYZ", "file"]);
    assert.ok(!JSON.stringify(saved).includes(token.slice(0, -4)), "only the last four characters come back");
    assert.equal(readFileSync(file, "utf8"), `# DevCrew\nDEVCREW_AUTH=subscription\nDEVCREW_MAX_USD_PER_MONTH=50\nDEVCREW_GITHUB_TOKEN=${token}\n`);
    assert.equal(parseConfig({ DEVCREW_GITHUB_TOKEN: token }).github.token, token);

    updateKey(file, "DEVCREW_GITHUB_TOKEN", "ghp_replaced000000000000000000000ABCD", started);
    assert.match(readFileSync(file, "utf8"), /^DEVCREW_GITHUB_TOKEN=ghp_replaced0+ABCD$/m);
    assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(token), "replaced, not added");

    // One GitHub token for everything (decision D18): there is no second key for pull requests any more, and the
    // token is never printed.
    const one = updateKey(file, "DEVCREW_GITHUB_TOKEN", token, started);
    assert.deepEqual(one.keys.filter((k) => k.key.startsWith("DEVCREW_GITHUB")).map((k) => [k.key, k.label]), [["DEVCREW_GITHUB_TOKEN", "GitHub token"]]);
    assert.match(github(one).help, /Contents and Pull requests: read and write/);
    assert.equal(github(one).note, undefined);
    const printed = JSON.stringify(redactConfig(parseConfig({ DEVCREW_GITHUB_TOKEN: token })));
    assert.ok(!printed.includes(token), "the token is never printed");
    assert.doesNotMatch(printed, /prToken|PR_TOKEN/);
    assert.match(JSON.stringify(redactConfig(parseConfig({}))), /not set \(public repositories only, and open-pr cannot open pull requests\)/);
    assert.throws(() => updateKey(file, "DEVCREW_GITHUB_PR_TOKEN", "ghp_x0000000000000000000000000", started), KeyError);

    // Refused, with nothing written and the value in no message.
    const before = readFileSync(file, "utf8");
    const refusedWith = (k: unknown, v: unknown, message: RegExp) =>
      assert.throws(() => updateKey(file, k, v, started), (error: Error) => error instanceof KeyError && message.test(error.message) && !(typeof v === "string" && v.length > 3 && error.message.includes(v)));
    refusedWith("DATABASE_URL", "postgres://x", /cannot be set from the screen/);
    refusedWith("DEVCREW_GITHUB_API", "https://evil.example", /cannot be set from the screen/);
    refusedWith("DEVCREW_GITHUB_TOKEN", "ghp_abc def", /characters a key never has/);
    refusedWith("DEVCREW_GITHUB_TOKEN", "ghp_abc\nDEVCREW_MAX_USD_PER_MONTH=500", /characters a key never has/);
    refusedWith("DEVCREW_GITHUB_TOKEN", "ghp_abc#comment", /characters a key never has/);
    refusedWith("DEVCREW_GITHUB_TOKEN", "", /Paste the GitHub token/);
    refusedWith("DEVCREW_GITHUB_TOKEN", 42, /Paste the GitHub token/);
    refusedWith("DEVCREW_GITHUB_TOKEN", "x".repeat(513), /512 characters at most/);
    refusedWith("LANGFUSE_HOST", "javascript:alert(1)", /must be an address/);
    // Valid alone, but Langfuse needs its address and both keys, or none.
    refusedWith("LANGFUSE_PUBLIC_KEY", "pk-lf-0000000000", /Set all of LANGFUSE_HOST/);
    assert.equal(readFileSync(file, "utf8"), before, "a refused key writes nothing");

    const removed = updateKey(file, "DEVCREW_GITHUB_TOKEN", null, started);
    assert.deepEqual([github(removed).set, github(removed).source], [false, "none"]);
    assert.equal(readFileSync(file, "utf8"), "# DevCrew\nDEVCREW_AUTH=subscription\nDEVCREW_MAX_USD_PER_MONTH=50\n");

    // A key from the shell wins over .env and is locked; DevCrew's own name for the API key is pointed out.
    const fromShell = { DEVCREW_GITHUB_TOKEN: "ghp_fromshell000000000000000000LOCK", DEVCREW_ANTHROPIC_API_KEY: "sk-ant-x0000000000" };
    const locked = keySettings(file, fromShell);
    assert.deepEqual([github(locked).source, github(locked).shown], ["environment", "…LOCK"]);
    assert.match(locked.keys.find((k) => k.key === "ANTHROPIC_API_KEY")!.note!, /DEVCREW_ANTHROPIC_API_KEY is also set/);
    assert.throws(() => updateKey(file, "DEVCREW_GITHUB_TOKEN", "ghp_other", fromShell), /set outside .env/);
    // The address is not a secret: it is shown as it is.
    updateKey(file, "LANGFUSE_PUBLIC_KEY", null, started);
    writeFileSync(file, `${readFileSync(file, "utf8")}LANGFUSE_PUBLIC_KEY=pk-lf-1111\nLANGFUSE_SECRET_KEY=sk-lf-2222\n`);
    assert.equal(updateKey(file, "LANGFUSE_HOST", "http://localhost:3100", started).keys.find((k) => k.key === "LANGFUSE_HOST")!.shown, "http://localhost:3100");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the config is frozen", () => {
  const config = parseConfig({ ANTHROPIC_API_KEY: key });
  assert.throws(() => {
    (config.budget as { maxUsdPerRun: number }).maxUsdPerRun = 999;
  }, TypeError);
});

test("the rules reader is on unless set off, except on the online screen, where it waits for the approve page (the project's way)", () => {
  const online = { DEVCREW_WEB_PUBLIC_URL: "https://devcrew.example.com", DEVCREW_WEB_PASSWORD: "correct horse battery" };
  assert.equal(parseConfig({}).conventions.reader, true);
  assert.equal(parseConfig({ DEVCREW_CONVENTIONS_READER: "off" }).conventions.reader, false);
  assert.equal(parseConfig(online).conventions.reader, false);
  assert.equal(parseConfig({ ...online, DEVCREW_CONVENTIONS_READER: "on" }).conventions.reader, true);
  assert.equal(parseConfig({ ...online, DEVCREW_CONVENTIONS_READER: "" }).conventions.reader, false, "empty is unset");
  assert.throws(() => parseConfig({ DEVCREW_CONVENTIONS_READER: "yes" }), /DEVCREW_CONVENTIONS_READER must be "on" or "off"/);
});
