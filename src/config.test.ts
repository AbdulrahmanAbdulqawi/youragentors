import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, parseConfig, redactConfig, requireCredentials } from "./config.ts";

const key = "sk-ant-test-0000000000001234";

test("applies defaults when only the API key is set", () => {
  const config = parseConfig({ ANTHROPIC_API_KEY: key });
  assert.equal(config.model, "claude-opus-5-5");
  assert.deepEqual(config.budget, { maxUsdPerRun: 0.5, maxUsdPerMonth: 20, maxUsdPerReview: 2 });
  assert.equal(config.databaseUrl, "postgres://devcrew:devcrew@localhost:5434/devcrew");
  assert.equal(config.langfuse, undefined);
  assert.deepEqual(config.retrieval, { topK: 10, minSimilarity: 0.8, maxSearches: 3 });
  assert.deepEqual(config.review, { minConfidence: 0.5 });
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

test("the API key is optional to load but required to call Claude", () => {
  const config = parseConfig({});
  assert.deepEqual(config.auth, { mode: "api_key", apiKey: undefined });
  assert.throws(() => requireCredentials(config), (e: unknown) => {
    assert.ok(e instanceof ConfigError);
    assert.match(e.message, /ANTHROPIC_API_KEY is required/);
    return true;
  });
  assert.deepEqual(requireCredentials(parseConfig({ ANTHROPIC_API_KEY: key })), {
    mode: "api_key",
    apiKey: key,
  });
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

test("rejects a half-configured Langfuse", () => {
  assert.throws(
    () => parseConfig({ ANTHROPIC_API_KEY: key, LANGFUSE_HOST: "http://localhost:3000" }),
    /or none of them/,
  );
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
  });
  const printed = JSON.stringify(redactConfig(config));
  assert.ok(!printed.includes(key));
  assert.ok(!printed.includes("hunter2"));
  assert.ok(!printed.includes("sk-lf-secret-abcdefgh"));
  assert.match(printed, /…1234/);
});

test("the config is frozen", () => {
  const config = parseConfig({ ANTHROPIC_API_KEY: key });
  assert.throws(() => {
    (config.budget as { maxUsdPerRun: number }).maxUsdPerRun = 999;
  }, TypeError);
});
