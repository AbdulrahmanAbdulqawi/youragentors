// The single place that reads environment variables. Nothing else in the
// codebase may touch process.env (see CLAUDE.md).

import { existsSync } from "node:fs";
import { z } from "zod";

const usd = (name: string, fallback: number) =>
  z.coerce
    .number({ error: `${name} must be a number (USD)` })
    .positive(`${name} must be greater than 0`)
    .default(fallback);

const optional = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const schema = z.object({
  DEVCREW_AUTH: z
    .enum(["api_key", "subscription"], { error: 'DEVCREW_AUTH must be "api_key" or "subscription"' })
    .default("api_key"),
  ANTHROPIC_API_KEY: optional,
  CLAUDE_CODE_OAUTH_TOKEN: optional,
  DEVCREW_MODEL: z.string().trim().min(1).default("claude-opus-5-5"),
  DEVCREW_MAX_USD_PER_RUN: usd("DEVCREW_MAX_USD_PER_RUN", 0.5),
  DEVCREW_MAX_USD_PER_MONTH: usd("DEVCREW_MAX_USD_PER_MONTH", 20),
  DEVCREW_MAX_USD_PER_REVIEW: usd("DEVCREW_MAX_USD_PER_REVIEW", 2),
  DEVCREW_REVIEW_MIN_CONFIDENCE: z.coerce
    .number({ error: "DEVCREW_REVIEW_MIN_CONFIDENCE must be a number" })
    .min(0, "DEVCREW_REVIEW_MIN_CONFIDENCE must be between 0 and 1")
    .max(1, "DEVCREW_REVIEW_MIN_CONFIDENCE must be between 0 and 1")
    .default(0.5),
  DATABASE_URL: z
    .string()
    .trim()
    .regex(/^postgres(ql)?:\/\//, "DATABASE_URL must start with postgres://")
    .default("postgres://devcrew:devcrew@localhost:5434/devcrew"),
  DEVCREW_EMBEDDING_MODEL: z.string().trim().min(1).default("Xenova/multilingual-e5-small"),
  DEVCREW_MODEL_CACHE: z.string().trim().min(1).default(".cache/models"),
  DEVCREW_TOP_K: z.coerce
    .number({ error: "DEVCREW_TOP_K must be a number" })
    .int("DEVCREW_TOP_K must be a whole number")
    .min(1, "DEVCREW_TOP_K must be between 1 and 30")
    .max(30, "DEVCREW_TOP_K must be between 1 and 30")
    .default(10),
  DEVCREW_MIN_SIMILARITY: z.coerce
    .number({ error: "DEVCREW_MIN_SIMILARITY must be a number" })
    .min(0, "DEVCREW_MIN_SIMILARITY must be between 0 and 1")
    .max(1, "DEVCREW_MIN_SIMILARITY must be between 0 and 1")
    .default(0.8),
  DEVCREW_MAX_SEARCHES: z.coerce
    .number({ error: "DEVCREW_MAX_SEARCHES must be a number" })
    .int("DEVCREW_MAX_SEARCHES must be a whole number")
    .min(0, "DEVCREW_MAX_SEARCHES must be between 0 and 6")
    .max(6, "DEVCREW_MAX_SEARCHES must be between 0 and 6")
    .default(3),
  DEVCREW_WEB_HOST: z.string().trim().min(1).default("127.0.0.1"),
  DEVCREW_WEB_PORT: z.coerce
    .number({ error: "DEVCREW_WEB_PORT must be a number" })
    .int("DEVCREW_WEB_PORT must be a whole number")
    .min(1, "DEVCREW_WEB_PORT must be between 1 and 65535")
    .max(65535, "DEVCREW_WEB_PORT must be between 1 and 65535")
    .default(4400),
  LANGFUSE_HOST: optional,
  LANGFUSE_PUBLIC_KEY: optional,
  LANGFUSE_SECRET_KEY: optional,
});

export interface Config {
  /**
   * How commands that call Claude (ask, golden) authenticate.
   * - "api_key": an Anthropic API key, billed per token. The default, and the
   *   only mode for servers and for anything run on behalf of someone else.
   * - "subscription": your own Claude plan, for local runs on your own
   *   machine. Uses `oauthToken` (from `claude setup-token`) when set,
   *   otherwise this machine's Claude Code login.
   */
  readonly auth:
    | { readonly mode: "api_key"; readonly apiKey?: string }
    | { readonly mode: "subscription"; readonly oauthToken?: string };
  readonly model: string;
  readonly budget: {
    /** Hard cap for a single run, in USD. */
    readonly maxUsdPerRun: number;
    /** Hard cap for a calendar month, in USD. */
    readonly maxUsdPerMonth: number;
    /** Hard cap for one review: its three reviewers and the synthesizer together. */
    readonly maxUsdPerReview: number;
  };
  readonly databaseUrl: string;
  readonly embedding: {
    /** Hugging Face model id, run locally. Must produce 384-dimension vectors. */
    readonly model: string;
    /** Directory where the downloaded model is cached. */
    readonly cacheDir: string;
  };
  readonly retrieval: {
    /** Chunks given to the model per question. */
    readonly topK: number;
    /**
     * Below this best cosine similarity the question is answered with
     * "I don't know" without calling the model.
     */
    readonly minSimilarity: number;
    /**
     * How many extra searches the model may run itself per question, with its
     * own words. 0 turns the search tool off.
     */
    readonly maxSearches: number;
  };
  readonly review: {
    /** Findings a reviewer is less sure of than this are left out of the review. */
    readonly minConfidence: number;
  };
  /** Where the local screen (the serve command) listens. */
  readonly web: {
    /** Keep this on the loopback address: the screen has no sign-in. */
    readonly host: string;
    readonly port: number;
  };
  /** Undefined when tracing is not configured. */
  readonly langfuse?: {
    readonly host: string;
    readonly publicKey: string;
    readonly secretKey: string;
  };
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}\n` +
        "Copy .env.example to .env and fill it in.",
    );
    this.name = "ConfigError";
  }
}

/** Build the config from an env-like object. Pure: reads nothing global. */
export function parseConfig(env: Record<string, string | undefined>): Config {
  // An empty value in .env means "not set", so the default applies.
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""),
  );
  const result = schema.safeParse(cleaned);
  const problems = result.success ? [] : result.error.issues.map((i) => i.message);

  const e = result.data;
  if (e) {
    if (e.DEVCREW_MAX_USD_PER_RUN > e.DEVCREW_MAX_USD_PER_MONTH) {
      problems.push("DEVCREW_MAX_USD_PER_RUN cannot be larger than DEVCREW_MAX_USD_PER_MONTH");
    }
    if (e.DEVCREW_MAX_USD_PER_REVIEW > e.DEVCREW_MAX_USD_PER_MONTH) {
      problems.push("DEVCREW_MAX_USD_PER_REVIEW cannot be larger than DEVCREW_MAX_USD_PER_MONTH");
    }
    const langfuse = [e.LANGFUSE_HOST, e.LANGFUSE_PUBLIC_KEY, e.LANGFUSE_SECRET_KEY];
    const set = langfuse.filter(Boolean).length;
    if (set !== 0 && set !== 3) {
      problems.push(
        "Set all of LANGFUSE_HOST, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, or none of them",
      );
    }
  }
  if (!e || problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    auth:
      e.DEVCREW_AUTH === "subscription"
        ? Object.freeze({ mode: "subscription" as const, oauthToken: e.CLAUDE_CODE_OAUTH_TOKEN })
        : Object.freeze({ mode: "api_key" as const, apiKey: e.ANTHROPIC_API_KEY }),
    model: e.DEVCREW_MODEL,
    budget: Object.freeze({
      maxUsdPerRun: e.DEVCREW_MAX_USD_PER_RUN,
      maxUsdPerMonth: e.DEVCREW_MAX_USD_PER_MONTH,
      maxUsdPerReview: e.DEVCREW_MAX_USD_PER_REVIEW,
    }),
    databaseUrl: e.DATABASE_URL,
    embedding: Object.freeze({
      model: e.DEVCREW_EMBEDDING_MODEL,
      cacheDir: e.DEVCREW_MODEL_CACHE,
    }),
    retrieval: Object.freeze({
      topK: e.DEVCREW_TOP_K,
      minSimilarity: e.DEVCREW_MIN_SIMILARITY,
      maxSearches: e.DEVCREW_MAX_SEARCHES,
    }),
    review: Object.freeze({ minConfidence: e.DEVCREW_REVIEW_MIN_CONFIDENCE }),
    web: Object.freeze({ host: e.DEVCREW_WEB_HOST, port: e.DEVCREW_WEB_PORT }),
    langfuse:
      e.LANGFUSE_HOST && e.LANGFUSE_PUBLIC_KEY && e.LANGFUSE_SECRET_KEY
        ? Object.freeze({
            host: e.LANGFUSE_HOST,
            publicKey: e.LANGFUSE_PUBLIC_KEY,
            secretKey: e.LANGFUSE_SECRET_KEY,
          })
        : undefined,
  });
}

/** Load .env (if present) and the process environment. Real env vars win. */
export function loadConfig(envFile = ".env"): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return parseConfig(process.env);
}

/** What a model call authenticates with. */
export type Credentials =
  | { readonly mode: "api_key"; readonly apiKey: string }
  | { readonly mode: "subscription"; readonly oauthToken?: string };

/** The credentials, or a clear error for commands that cannot run without them. */
export function requireCredentials(config: Config): Credentials {
  if (config.auth.mode === "subscription") return config.auth;
  if (!config.auth.apiKey) {
    throw new ConfigError([
      "ANTHROPIC_API_KEY is required (or set DEVCREW_AUTH=subscription to use your Claude plan for local runs)",
    ]);
  }
  return { mode: "api_key", apiKey: config.auth.apiKey };
}

const mask = (secret: string) => (secret.length > 8 ? `…${secret.slice(-4)}` : "****");

/** A copy that is safe to print: secrets are masked. */
export function redactConfig(config: Config): unknown {
  return {
    ...config,
    auth:
      config.auth.mode === "subscription"
        ? {
            mode: "subscription",
            oauthToken: config.auth.oauthToken
              ? mask(config.auth.oauthToken)
              : "not set (uses this machine's Claude Code login)",
          }
        : {
            mode: "api_key",
            apiKey: config.auth.apiKey
              ? mask(config.auth.apiKey)
              : "not set (needed for ask and golden)",
          },
    databaseUrl: config.databaseUrl.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:****@"),
    langfuse: config.langfuse
      ? { ...config.langfuse, secretKey: mask(config.langfuse.secretKey) }
      : "not configured",
  };
}
