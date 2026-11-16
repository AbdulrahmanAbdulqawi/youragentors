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
  ANTHROPIC_API_KEY: optional,
  DEVCREW_MODEL: z.string().trim().min(1).default("claude-opus-5-5"),
  DEVCREW_MAX_USD_PER_RUN: usd("DEVCREW_MAX_USD_PER_RUN", 0.5),
  DEVCREW_MAX_USD_PER_MONTH: usd("DEVCREW_MAX_USD_PER_MONTH", 20),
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
    .default(8),
  DEVCREW_MIN_SIMILARITY: z.coerce
    .number({ error: "DEVCREW_MIN_SIMILARITY must be a number" })
    .min(0, "DEVCREW_MIN_SIMILARITY must be between 0 and 1")
    .max(1, "DEVCREW_MIN_SIMILARITY must be between 0 and 1")
    .default(0.8),
  LANGFUSE_HOST: optional,
  LANGFUSE_PUBLIC_KEY: optional,
  LANGFUSE_SECRET_KEY: optional,
});

export interface Config {
  /** Needed by commands that call Claude (ask, golden); not by index. */
  readonly anthropicApiKey?: string;
  readonly model: string;
  readonly budget: {
    /** Hard cap for a single run, in USD. */
    readonly maxUsdPerRun: number;
    /** Hard cap for a calendar month, in USD. */
    readonly maxUsdPerMonth: number;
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
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    model: e.DEVCREW_MODEL,
    budget: Object.freeze({
      maxUsdPerRun: e.DEVCREW_MAX_USD_PER_RUN,
      maxUsdPerMonth: e.DEVCREW_MAX_USD_PER_MONTH,
    }),
    databaseUrl: e.DATABASE_URL,
    embedding: Object.freeze({
      model: e.DEVCREW_EMBEDDING_MODEL,
      cacheDir: e.DEVCREW_MODEL_CACHE,
    }),
    retrieval: Object.freeze({
      topK: e.DEVCREW_TOP_K,
      minSimilarity: e.DEVCREW_MIN_SIMILARITY,
    }),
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

/** The API key, or a clear error for commands that cannot run without it. */
export function requireApiKey(config: Config): string {
  if (!config.anthropicApiKey) throw new ConfigError(["ANTHROPIC_API_KEY is required"]);
  return config.anthropicApiKey;
}

const mask = (secret: string) => (secret.length > 8 ? `…${secret.slice(-4)}` : "****");

/** A copy that is safe to print: secrets are masked. */
export function redactConfig(config: Config): unknown {
  return {
    ...config,
    anthropicApiKey: config.anthropicApiKey
      ? mask(config.anthropicApiKey)
      : "not set (needed for ask and golden)",
    databaseUrl: config.databaseUrl.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:****@"),
    langfuse: config.langfuse
      ? { ...config.langfuse, secretKey: mask(config.langfuse.secretKey) }
      : "not configured",
  };
}
