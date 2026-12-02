// The single place that reads environment variables. Nothing else in the
// codebase may touch process.env (see CLAUDE.md).

import path from "node:path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";

/**
 * The environment as it was when DevCrew started, before any .env was loaded:
 * what the shell or Docker set. It wins over .env, so the screen cannot
 * change a value that comes from here.
 */
const startupEnv: Readonly<Record<string, string | undefined>> = Object.freeze({ ...process.env });

const usd = (name: string, fallback: number) =>
  z.coerce
    .number({ error: `${name} must be a number (USD)` })
    .positive(`${name} must be greater than 0`)
    .default(fallback);

/** A whole number of at least 1: a count of tool calls or projects, or a size in MB. */
const count = (name: string, fallback: number) =>
  z.coerce
    .number({ error: `${name} must be a whole number` })
    .int(`${name} must be a whole number`)
    .positive(`${name} must be at least 1`)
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
  // The same key under a name only DevCrew reads. Use it where the environment is
  // shared with a Claude Code session (a cloud environment), which would otherwise
  // pick ANTHROPIC_API_KEY up for its own calls. It wins when both are set.
  DEVCREW_ANTHROPIC_API_KEY: optional,
  CLAUDE_CODE_OAUTH_TOKEN: optional,
  DEVCREW_MODEL: z.string().trim().min(1).default("claude-opus-5-5"),
  // One model per reviewer; unset or empty means DEVCREW_MODEL.
  DEVCREW_REVIEW_MODEL_CORRECTNESS: optional,
  DEVCREW_REVIEW_MODEL_SECURITY: optional,
  DEVCREW_REVIEW_MODEL_TESTS: optional,
  DEVCREW_MAX_USD_PER_RUN: usd("DEVCREW_MAX_USD_PER_RUN", 0.5),
  DEVCREW_MAX_USD_PER_MONTH: usd("DEVCREW_MAX_USD_PER_MONTH", 20),
  DEVCREW_MAX_USD_PER_REVIEW: usd("DEVCREW_MAX_USD_PER_REVIEW", 2),
  DEVCREW_MAX_USD_PER_IMPLEMENT: usd("DEVCREW_MAX_USD_PER_IMPLEMENT", 3),
  // Decision D4: what running one plan's specs may spend in all.
  DEVCREW_MAX_USD_PER_PLAN: usd("DEVCREW_MAX_USD_PER_PLAN", 8),
  // Mentor v1, decisions L2 and L6: what one lesson of the learning section may spend, its implement run and teacher together.
  DEVCREW_MAX_USD_PER_LESSON: usd("DEVCREW_MAX_USD_PER_LESSON", 1),
  // Mentor v2, decision N-D3: what one lesson on the learner's own project may spend, its plan, run and teacher together.
  DEVCREW_MAX_USD_PER_PROJECT_LESSON: usd("DEVCREW_MAX_USD_PER_PROJECT_LESSON", 5),
  // The project's way (W3): what one reading of a project's structure and design rules may spend.
  DEVCREW_MAX_USD_PER_CONVENTIONS: usd("DEVCREW_MAX_USD_PER_CONVENTIONS", 0.3),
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
  // The test sandbox (v3, decision D1): limits on each run of a target's tests in Docker.
  DEVCREW_SANDBOX_TIMEOUT_S: z.coerce
    .number({ error: "DEVCREW_SANDBOX_TIMEOUT_S must be a number" })
    .int("DEVCREW_SANDBOX_TIMEOUT_S must be a whole number of seconds")
    .min(10, "DEVCREW_SANDBOX_TIMEOUT_S must be between 10 and 3600")
    .max(3600, "DEVCREW_SANDBOX_TIMEOUT_S must be between 10 and 3600")
    .default(600),
  DEVCREW_SANDBOX_CPUS: z.coerce
    .number({ error: "DEVCREW_SANDBOX_CPUS must be a number" })
    .min(0.5, "DEVCREW_SANDBOX_CPUS must be between 0.5 and 16")
    .max(16, "DEVCREW_SANDBOX_CPUS must be between 0.5 and 16")
    .default(2),
  DEVCREW_SANDBOX_MEMORY_MB: z.coerce
    .number({ error: "DEVCREW_SANDBOX_MEMORY_MB must be a number" })
    .int("DEVCREW_SANDBOX_MEMORY_MB must be a whole number")
    .min(256, "DEVCREW_SANDBOX_MEMORY_MB must be between 256 and 32768")
    .max(32768, "DEVCREW_SANDBOX_MEMORY_MB must be between 256 and 32768")
    .default(2048),
  // The memory all test runs may use at once (2026-11-30). Unset: Docker's total less 3 GB. Set it where Docker reports
  // more than it may use: the online screen's own Docker has a memory cap but reports the whole server's memory.
  DEVCREW_SANDBOX_TOTAL_MEMORY_MB: z.coerce
    .number({ error: "DEVCREW_SANDBOX_TOTAL_MEMORY_MB must be a number" })
    .int("DEVCREW_SANDBOX_TOTAL_MEMORY_MB must be a whole number")
    .min(1024, "DEVCREW_SANDBOX_TOTAL_MEMORY_MB must be between 1024 and 262144")
    .max(262144, "DEVCREW_SANDBOX_TOTAL_MEMORY_MB must be between 1024 and 262144")
    .optional(),
  // Whether this screen builds and runs test boxes (2026-11-30). They need Docker: unset, they are on, except on the
  // online screen (DEVCREW_WEB_PUBLIC_URL set), which has Docker only when its compose file gives it its own
  // (docker-compose.coolify.yml, the docker service) and says so here.
  DEVCREW_TEST_BOXES: z.enum(["on", "off"], { error: 'DEVCREW_TEST_BOXES must be "on" or "off"' }).optional(),
  // The project's way (2026-12-02): whether the rules reader runs after Add and Refresh. Unset: on, except on the
  // online screen, where it waits until people can see and approve its rules there (W9).
  DEVCREW_CONVENTIONS_READER: z.enum(["on", "off"], { error: 'DEVCREW_CONVENTIONS_READER must be "on" or "off"' }).optional(),
  // v5 (decision D14): the most one test box build may take (downloading its packages included).
  DEVCREW_BOX_BUILD_TIMEOUT_S: z.coerce
    .number({ error: "DEVCREW_BOX_BUILD_TIMEOUT_S must be a number" })
    .int("DEVCREW_BOX_BUILD_TIMEOUT_S must be a whole number of seconds")
    .min(60, "DEVCREW_BOX_BUILD_TIMEOUT_S must be between 60 and 7200")
    .max(7200, "DEVCREW_BOX_BUILD_TIMEOUT_S must be between 60 and 7200")
    .default(1800),
  DEVCREW_WEB_HOST: z.string().trim().min(1).default("127.0.0.1"),
  DEVCREW_WEB_PORT: z.coerce
    .number({ error: "DEVCREW_WEB_PORT must be a number" })
    .int("DEVCREW_WEB_PORT must be a whole number")
    .min(1, "DEVCREW_WEB_PORT must be between 1 and 65535")
    .max(65535, "DEVCREW_WEB_PORT must be between 1 and 65535")
    .default(4400),
  // The address people open the screen at when it runs behind a proxy (Coolify), like
  // https://devcrew.example.com. Unset: the screen answers only to its local address.
  DEVCREW_WEB_PUBLIC_URL: optional,
  // The screen's sign-in. Required with DEVCREW_WEB_PUBLIC_URL. Never logged.
  DEVCREW_WEB_PASSWORD: optional,
  // Sign in with GitHub (decision D19, 2026-11-30): the GitHub App other people sign in through. All four or none.
  // The client ID is public (it goes in the address of GitHub's sign-in page); the secret and the key are never logged.
  DEVCREW_GITHUB_APP_CLIENT_ID: optional,
  DEVCREW_GITHUB_APP_CLIENT_SECRET: optional,
  // The App's name in its public address, https://github.com/apps/<slug>: where a person installs it.
  DEVCREW_GITHUB_APP_SLUG: optional,
  // The key that locks people's GitHub tokens in Postgres: 32 random bytes in base64. Losing it only means everyone
  // signs in with GitHub once more.
  DEVCREW_TOKEN_KEY: optional,
  // D19: what one person who signed in with GitHub may spend in a month. Everyone but the owner together stays under
  // half of DEVCREW_MAX_USD_PER_MONTH (src/budget.ts).
  DEVCREW_MAX_USD_PER_PERSON_MONTH: usd("DEVCREW_MAX_USD_PER_PERSON_MONTH", 5),
  // D19: how many projects one person who signed in with GitHub may have, and how big a repository they may copy.
  DEVCREW_PERSON_MAX_PROJECTS: count("DEVCREW_PERSON_MAX_PROJECTS", 3),
  DEVCREW_PERSON_MAX_REPO_MB: count("DEVCREW_PERSON_MAX_REPO_MB", 300),
  // The most tool calls one agent may make in one run (decision D12: money decides how many are made, up to these).
  DEVCREW_TOOL_CALLS_IMPLEMENTER: count("DEVCREW_TOOL_CALLS_IMPLEMENTER", 100),
  DEVCREW_TOOL_CALLS_PLANNER: count("DEVCREW_TOOL_CALLS_PLANNER", 40),
  DEVCREW_TOOL_CALLS_SPEC_WRITER: count("DEVCREW_TOOL_CALLS_SPEC_WRITER", 30),
  LANGFUSE_HOST: optional,
  LANGFUSE_PUBLIC_KEY: optional,
  LANGFUSE_SECRET_KEY: optional,
  // Decision D18 (2026-11-30, replacing D5's read-only token and D13's second one): the one fine-grained token for every
  // GitHub operation: reading, copying, fetching DevCrew's own branches, pushing a new devcrew/* branch and opening its
  // draft pull request. Never logged.
  DEVCREW_GITHUB_TOKEN: optional,
  DEVCREW_GITHUB_API: z.string().trim().url("DEVCREW_GITHUB_API must be a URL").default("https://api.github.com"),
  // Where DevCrew keeps its own copies of projects: copied from GitHub, or uploaded on the online screen (2026-11-29).
  // The only project folders DevCrew writes or removes. Default: .cache/repos in DevCrew's folder; /repos on Coolify.
  DEVCREW_REPOS_DIR: optional,
  // The folder the Projects page lists to pick a project from. Default: the folder that holds DevCrew's own folder.
  DEVCREW_PROJECTS_ROOT: optional,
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
    /** Hard cap for one implement run: the implementer and the review of its proposal together. */
    readonly maxUsdPerImplement: number;
    /** What running one plan's specs may spend in all, side by side (decision D4). */
    readonly maxUsdPerPlan: number;
    /** What one lesson of the learning section may spend: its implement run and the teacher together (decision L2). */
    readonly maxUsdPerLesson: number;
    /** What one lesson on the learner's own project may spend: its plan, implement run and teacher together (N-D3). */
    readonly maxUsdPerProjectLesson: number;
    /** The project's way (W3): what one reading of a project's rules may spend. */
    readonly maxUsdPerConventions: number;
    /** What one person who signed in with GitHub may spend in a calendar month (decision D19). */
    readonly maxUsdPerPersonMonth: number;
  };
  /** Limits that are not money: changeable on the Settings page like the budget (2026-12-02). */
  readonly limits: {
    /** The most tool calls one agent may make in one run; money decides how many are made, up to these (D12). */
    readonly toolCalls: { readonly implementer: number; readonly planner: number; readonly specWriter: number };
    /** What one person who signed in with GitHub may have (D19): projects, and the size of a repository they copy. */
    readonly person: { readonly maxProjects: number; readonly maxRepoMb: number };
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
    /**
     * The model each reviewer runs on: its DEVCREW_REVIEW_MODEL_* setting, or
     * DEVCREW_MODEL. The keys are the reviewer kinds in reviewer.ts (a test
     * checks they match; importing them here would load the Agent SDK).
     */
    readonly models: { readonly correctness: string; readonly security: string; readonly tests: string };
  };
  /** Limits on each run of a target's tests in the sandbox (v3). */
  /** The project's way: whether the rules reader runs after Add, Refresh and index (DEVCREW_CONVENTIONS_READER). */
  readonly conventions: { readonly reader: boolean };
  readonly sandbox: {
    readonly timeoutS: number;
    readonly cpus: number;
    readonly memoryMb: number;
    /** The most one test box build may take (v5, decision D14). */
    readonly buildTimeoutS: number;
    /** Whether this screen builds and runs test boxes: they need Docker (DEVCREW_TEST_BOXES). */
    readonly boxes: boolean;
    /** The memory all test runs may use at once; undefined: Docker's total less the headroom. */
    readonly totalMemoryMb?: number;
  };
  /** Where the local screen (the serve command) listens. */
  readonly web: {
    /** Keep this on the loopback address unless a password is set. */
    readonly host: string;
    readonly port: number;
    /** The origin people open the screen at behind a proxy, like "https://devcrew.example.com". */
    readonly publicUrl?: string;
    /** Asked for on every request when set. Always set when publicUrl is. */
    readonly password?: string;
  };
  /**
   * Sign in with GitHub (decision D19): the GitHub App other people sign in through; undefined when it is off. When on,
   * the password is set too (the owner's way in) and the screen has an https address or is on the loopback address.
   */
  readonly githubApp?: {
    /** Public: it is part of the address of GitHub's sign-in page. */
    readonly clientId: string;
    readonly clientSecret: string;
    /** The App's name in https://github.com/apps/<slug>. */
    readonly slug: string;
    /** 32 bytes in base64: the key that locks people's tokens in Postgres. */
    readonly tokenKey: string;
  };
  /** Undefined when tracing is not configured. */
  readonly langfuse?: {
    readonly host: string;
    readonly publicKey: string;
    readonly secretKey: string;
  };
  /** GitHub (decision D18): one token for every operation; undefined when none is set (public repositories only). */
  readonly github: {
    readonly apiUrl: string;
    readonly token?: string;
  };
  /** Where projects come from (2026-11-29): absolute folders. */
  readonly projects: {
    /** DevCrew's own copies (GitHub, uploads): the only project folders it writes or removes. */
    readonly reposDir: string;
    /** The folder the Projects page lists to pick a project from. */
    readonly root: string;
  };
}

export class ConfigError extends Error {
  /** Each problem on its own, for a message that needs no .env advice (the Settings page's keys). */
  readonly problems: readonly string[];
  constructor(problems: string[]) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}\n` +
        "Copy .env.example to .env and fill it in.",
    );
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/** A key the Settings page refused, in plain words. Never holds the key. */
export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyError";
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
    if (e.DEVCREW_MAX_USD_PER_LESSON > e.DEVCREW_MAX_USD_PER_MONTH) {
      problems.push("DEVCREW_MAX_USD_PER_LESSON cannot be larger than DEVCREW_MAX_USD_PER_MONTH");
    }
    if (e.DEVCREW_MAX_USD_PER_PROJECT_LESSON > e.DEVCREW_MAX_USD_PER_MONTH) {
      problems.push("DEVCREW_MAX_USD_PER_PROJECT_LESSON cannot be larger than DEVCREW_MAX_USD_PER_MONTH");
    }
    if (e.DEVCREW_MAX_USD_PER_CONVENTIONS > e.DEVCREW_MAX_USD_PER_MONTH) {
      problems.push("DEVCREW_MAX_USD_PER_CONVENTIONS cannot be larger than DEVCREW_MAX_USD_PER_MONTH");
    }
    // DEVCREW_MAX_USD_PER_IMPLEMENT is not checked against the month: an implement
    // run's allowance is already the smaller of the two (allowanceForRun), and the
    // Settings page, which cannot change this cap, would otherwise refuse a monthly
    // limit below $3.
    const langfuse = [e.LANGFUSE_HOST, e.LANGFUSE_PUBLIC_KEY, e.LANGFUSE_SECRET_KEY];
    const set = langfuse.filter(Boolean).length;
    if (set !== 0 && set !== 3) {
      problems.push(
        "Set all of LANGFUSE_HOST, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, or none of them",
      );
    }
    if (e.DEVCREW_WEB_PUBLIC_URL !== undefined && publicOrigin(e.DEVCREW_WEB_PUBLIC_URL) === undefined) {
      problems.push("DEVCREW_WEB_PUBLIC_URL must be an address like https://devcrew.example.com, with nothing after the name");
    }
    if (e.DEVCREW_WEB_PUBLIC_URL !== undefined && e.DEVCREW_WEB_PASSWORD === undefined) {
      problems.push(
        "DEVCREW_WEB_PUBLIC_URL is set, so DEVCREW_WEB_PASSWORD must be set too: without it anyone who finds the address can spend the budget",
      );
    }
    if (e.DEVCREW_WEB_PASSWORD !== undefined && e.DEVCREW_WEB_PASSWORD.length < 12) {
      problems.push("DEVCREW_WEB_PASSWORD must be at least 12 characters long");
    }
    problems.push(...githubAppProblems(e));
  }
  if (!e || problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    auth:
      e.DEVCREW_AUTH === "subscription"
        ? Object.freeze({ mode: "subscription" as const, oauthToken: e.CLAUDE_CODE_OAUTH_TOKEN })
        : Object.freeze({ mode: "api_key" as const, apiKey: e.DEVCREW_ANTHROPIC_API_KEY ?? e.ANTHROPIC_API_KEY }),
    model: e.DEVCREW_MODEL,
    budget: Object.freeze({
      maxUsdPerRun: e.DEVCREW_MAX_USD_PER_RUN,
      maxUsdPerMonth: e.DEVCREW_MAX_USD_PER_MONTH,
      maxUsdPerReview: e.DEVCREW_MAX_USD_PER_REVIEW,
      maxUsdPerImplement: e.DEVCREW_MAX_USD_PER_IMPLEMENT,
      maxUsdPerPlan: e.DEVCREW_MAX_USD_PER_PLAN,
      maxUsdPerLesson: e.DEVCREW_MAX_USD_PER_LESSON,
      maxUsdPerProjectLesson: e.DEVCREW_MAX_USD_PER_PROJECT_LESSON,
      maxUsdPerConventions: e.DEVCREW_MAX_USD_PER_CONVENTIONS,
      maxUsdPerPersonMonth: e.DEVCREW_MAX_USD_PER_PERSON_MONTH,
    }),
    limits: Object.freeze({
      toolCalls: Object.freeze({
        implementer: e.DEVCREW_TOOL_CALLS_IMPLEMENTER,
        planner: e.DEVCREW_TOOL_CALLS_PLANNER,
        specWriter: e.DEVCREW_TOOL_CALLS_SPEC_WRITER,
      }),
      person: Object.freeze({ maxProjects: e.DEVCREW_PERSON_MAX_PROJECTS, maxRepoMb: e.DEVCREW_PERSON_MAX_REPO_MB }),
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
    review: Object.freeze({
      minConfidence: e.DEVCREW_REVIEW_MIN_CONFIDENCE,
      models: Object.freeze({
        correctness: e.DEVCREW_REVIEW_MODEL_CORRECTNESS ?? e.DEVCREW_MODEL,
        security: e.DEVCREW_REVIEW_MODEL_SECURITY ?? e.DEVCREW_MODEL,
        tests: e.DEVCREW_REVIEW_MODEL_TESTS ?? e.DEVCREW_MODEL,
      }),
    }),
    conventions: Object.freeze({
      reader: (e.DEVCREW_CONVENTIONS_READER ?? (e.DEVCREW_WEB_PUBLIC_URL === undefined ? "on" : "off")) === "on",
    }),
    sandbox: Object.freeze({
      timeoutS: e.DEVCREW_SANDBOX_TIMEOUT_S,
      cpus: e.DEVCREW_SANDBOX_CPUS,
      memoryMb: e.DEVCREW_SANDBOX_MEMORY_MB,
      buildTimeoutS: e.DEVCREW_BOX_BUILD_TIMEOUT_S,
      boxes: (e.DEVCREW_TEST_BOXES ?? (e.DEVCREW_WEB_PUBLIC_URL === undefined ? "on" : "off")) === "on",
      ...(e.DEVCREW_SANDBOX_TOTAL_MEMORY_MB === undefined ? {} : { totalMemoryMb: e.DEVCREW_SANDBOX_TOTAL_MEMORY_MB }),
    }),
    web: Object.freeze({
      host: e.DEVCREW_WEB_HOST,
      port: e.DEVCREW_WEB_PORT,
      publicUrl: e.DEVCREW_WEB_PUBLIC_URL === undefined ? undefined : publicOrigin(e.DEVCREW_WEB_PUBLIC_URL),
      password: e.DEVCREW_WEB_PASSWORD,
    }),
    ...(e.DEVCREW_GITHUB_APP_CLIENT_ID && e.DEVCREW_GITHUB_APP_CLIENT_SECRET && e.DEVCREW_GITHUB_APP_SLUG && e.DEVCREW_TOKEN_KEY
      ? {
          githubApp: Object.freeze({
            clientId: e.DEVCREW_GITHUB_APP_CLIENT_ID,
            clientSecret: e.DEVCREW_GITHUB_APP_CLIENT_SECRET,
            slug: e.DEVCREW_GITHUB_APP_SLUG,
            tokenKey: e.DEVCREW_TOKEN_KEY,
          }),
        }
      : {}),
    langfuse:
      e.LANGFUSE_HOST && e.LANGFUSE_PUBLIC_KEY && e.LANGFUSE_SECRET_KEY
        ? Object.freeze({
            host: e.LANGFUSE_HOST,
            publicKey: e.LANGFUSE_PUBLIC_KEY,
            secretKey: e.LANGFUSE_SECRET_KEY,
          })
        : undefined,
    github: Object.freeze({ apiUrl: e.DEVCREW_GITHUB_API.replace(/\/+$/, ""), token: e.DEVCREW_GITHUB_TOKEN }),
    projects: Object.freeze({
      reposDir: path.resolve(e.DEVCREW_REPOS_DIR ?? path.join(process.cwd(), ".cache", "repos")),
      root: path.resolve(e.DEVCREW_PROJECTS_ROOT ?? path.dirname(process.cwd())),
    }),
  });
}

/** The names a screen listening only on this computer has. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** The App's four values, by name: all four set, or none. */
const GITHUB_APP_KEYS = ["DEVCREW_GITHUB_APP_CLIENT_ID", "DEVCREW_GITHUB_APP_CLIENT_SECRET", "DEVCREW_GITHUB_APP_SLUG", "DEVCREW_TOKEN_KEY"] as const;

/** Whether a value is exactly 32 bytes in standard base64, as `randomBytes(32).toString("base64")` writes them. */
function isTokenKey(value: string): boolean {
  return /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").toString("base64") === value;
}

/**
 * What is wrong with the GitHub App's settings (decision D19), each in plain words; none when sign-in with GitHub is
 * off or set up right. Never repeats a value: the secret and the key are not logged.
 */
function githubAppProblems(e: z.infer<typeof schema>): string[] {
  const missing = GITHUB_APP_KEYS.filter((key) => e[key] === undefined);
  if (missing.length === GITHUB_APP_KEYS.length) return [];
  if (missing.length > 0) {
    return [`Sign in with GitHub needs all of ${GITHUB_APP_KEYS.join(", ")}, or none of them. Missing: ${missing.join(", ")}`];
  }
  const problems: string[] = [];
  if (e.DEVCREW_WEB_PASSWORD === undefined) {
    problems.push("Sign in with GitHub is set up, so DEVCREW_WEB_PASSWORD must be set too: it is the owner's way in, and the only way to Settings");
  }
  const publicUrl = e.DEVCREW_WEB_PUBLIC_URL === undefined ? undefined : publicOrigin(e.DEVCREW_WEB_PUBLIC_URL);
  const reachable = e.DEVCREW_WEB_PUBLIC_URL === undefined ? LOOPBACK_HOSTS.has(e.DEVCREW_WEB_HOST) : publicUrl?.startsWith("https:") === true;
  if (!reachable) {
    problems.push(
      "Sign in with GitHub needs DEVCREW_WEB_PUBLIC_URL to be an https address, or, to try it on this computer, the screen on the loopback address (DEVCREW_WEB_HOST=127.0.0.1)",
    );
  }
  if (!/^[A-Za-z0-9._-]+$/.test(e.DEVCREW_GITHUB_APP_CLIENT_ID!)) {
    problems.push("DEVCREW_GITHUB_APP_CLIENT_ID must be the Client ID from the App's page on GitHub, with nothing around it");
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.DEVCREW_GITHUB_APP_SLUG!)) {
    problems.push("DEVCREW_GITHUB_APP_SLUG must be the App's name as in https://github.com/apps/<slug>: lowercase letters, digits and dashes");
  }
  if (!isTokenKey(e.DEVCREW_TOKEN_KEY!)) {
    problems.push(
      `DEVCREW_TOKEN_KEY must be 32 random bytes in base64 (44 characters), made once with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }
  if (e.DEVCREW_MAX_USD_PER_PERSON_MONTH > e.DEVCREW_MAX_USD_PER_MONTH / 2) {
    problems.push(
      "DEVCREW_MAX_USD_PER_PERSON_MONTH cannot be larger than half of DEVCREW_MAX_USD_PER_MONTH: everyone but the owner shares that half (decision D19)",
    );
  }
  return problems;
}

/** The origin of an http(s) address with nothing after its name (a trailing "/" is fine), or undefined. */
function publicOrigin(address: string): string | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  const bare = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  return (url.protocol === "https:" || url.protocol === "http:") && bare ? url.origin : undefined;
}

/** Load .env (if present) and the process environment. Real env vars win. */
export function loadConfig(envFile = ".env"): Config {
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return parseConfig(process.env);
}

/**
 * Reads .env again, for a process that keeps running (the screen) after the
 * file changed. Like loadConfig, the environment DevCrew started with wins over
 * .env, and the limits changed on the Settings page (`overrides`, kept in the
 * database: src/setting-overrides.ts) win over both. Throws ConfigError when
 * the result is not valid, so a limit is never silently left out.
 */
export function reloadConfig(envFile = ".env", overrides: Readonly<Record<string, string>> = {}): Config {
  const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  return parseConfig({ ...fromFile, ...startupEnv, ...overrides });
}

// ---- Limits a person may change from the screen ------------------------------

/**
 * The limits the Settings page can change: spending limits, the review
 * threshold, how many tool calls each agent may make, and what one person may
 * have. Keys and tokens are in KEYS below; the model, the database, the API
 * addresses and everything else are set in .env or the environment. A change
 * made on the page is kept in the database and wins over .env and the
 * environment (Coolify's settings included), so the owner can change every
 * limit on the online screen too (asked for by Abdulrahman, 2026-12-02). The
 * ranges guard against typing mistakes (5000 for 50); the schema above still
 * decides what is valid.
 */
export const ADJUSTABLE = [
  {
    key: "DEVCREW_MAX_USD_PER_MONTH",
    group: "money",
    label: "Monthly limit",
    help: "DevCrew stops starting reviews and questions once this month's spending reaches it.",
    unit: "usd",
    min: 1,
    max: 500,
    read: (c: Config) => c.budget.maxUsdPerMonth,
  },
  {
    key: "DEVCREW_MAX_USD_PER_REVIEW",
    group: "money",
    label: "Limit per review",
    help: "The most one review may cost, its three reviewers together. A change too big for it is refused before anything is spent.",
    unit: "usd",
    min: 0.1,
    max: 20,
    read: (c: Config) => c.budget.maxUsdPerReview,
  },
  {
    key: "DEVCREW_MAX_USD_PER_IMPLEMENT",
    group: "money",
    label: "Limit per change",
    help: "The most one implement run may cost: half for the implementer, the rest for the review and any fix rounds. A big feature across many files needs more.",
    unit: "usd",
    min: 0.5,
    max: 30,
    read: (c: Config) => c.budget.maxUsdPerImplement,
  },
  {
    key: "DEVCREW_MAX_USD_PER_PLAN",
    group: "money",
    label: "Limit per plan",
    help: "The most one plan run may cost, all its specs together. Each spec still stops at the limit per change; a spec that does not fit in what is left is skipped.",
    unit: "usd",
    min: 1,
    max: 100,
    read: (c: Config) => c.budget.maxUsdPerPlan,
  },
  {
    key: "DEVCREW_MAX_USD_PER_RUN",
    group: "money",
    label: "Limit per question",
    help: "The most one question to the Librarian (ask), one spec draft or one plan may cost. Planning a big feature reads more of the project, so it needs more than a question.",
    unit: "usd",
    min: 0.05,
    max: 10,
    read: (c: Config) => c.budget.maxUsdPerRun,
  },
  {
    key: "DEVCREW_MAX_USD_PER_LESSON",
    group: "money",
    label: "Limit per practice lesson",
    help: "The most one lesson on the practice restaurant may cost: the crew's fix and the teacher together.",
    unit: "usd",
    min: 0.25,
    max: 10,
    read: (c: Config) => c.budget.maxUsdPerLesson,
  },
  {
    key: "DEVCREW_MAX_USD_PER_PROJECT_LESSON",
    group: "money",
    label: "Limit per lesson on your project",
    help: "The most one lesson on one of your own projects may cost: the crew's plan, the fix and its review, and the teacher together. Real projects have bigger files than the practice restaurant, so their reviews need more room.",
    unit: "usd",
    min: 0.5,
    max: 20,
    read: (c: Config) => c.budget.maxUsdPerProjectLesson,
  },
  {
    key: "DEVCREW_MAX_USD_PER_CONVENTIONS",
    group: "money",
    label: "Limit per reading of a project's way",
    help: "The most one reading of how a project writes code may cost: its structure and design, after Add or Refresh. A Refresh that finds nothing new reads nothing and costs nothing.",
    unit: "usd",
    min: 0.05,
    max: 5,
    read: (c: Config) => c.budget.maxUsdPerConventions,
  },
  {
    key: "DEVCREW_REVIEW_MIN_CONFIDENCE",
    group: "money",
    label: "Leave out findings below",
    help: "Findings a reviewer is less sure of than this are shown separately, as \"the reviewer was not sure\". Lower shows more, higher shows less.",
    unit: "fraction",
    min: 0,
    max: 1,
    read: (c: Config) => c.review.minConfidence,
  },
  {
    key: "DEVCREW_TOOL_CALLS_IMPLEMENTER",
    group: "steps",
    label: "Steps for the implementer",
    help: "The most tool calls (reading, searching and editing files) the implementer may make in one round. The money still decides how many it really makes: a big change across many files needs more of both.",
    unit: "count",
    min: 10,
    max: 300,
    read: (c: Config) => c.limits.toolCalls.implementer,
  },
  {
    key: "DEVCREW_TOOL_CALLS_PLANNER",
    group: "steps",
    label: "Steps for the planner",
    help: "The most tool calls the planner may make while it reads the project to split a request into specs.",
    unit: "count",
    min: 5,
    max: 150,
    read: (c: Config) => c.limits.toolCalls.planner,
  },
  {
    key: "DEVCREW_TOOL_CALLS_SPEC_WRITER",
    group: "steps",
    label: "Steps for the spec writer",
    help: "The most tool calls the spec writer may make while it reads the project to draft one spec.",
    unit: "count",
    min: 5,
    max: 150,
    read: (c: Config) => c.limits.toolCalls.specWriter,
  },
  {
    key: "DEVCREW_MAX_USD_PER_PERSON_MONTH",
    group: "people",
    label: "A person's monthly limit",
    help: "What one person who signed in with GitHub may spend in a month. Everyone but you together stays under half of the monthly limit.",
    unit: "usd",
    min: 0.5,
    max: 100,
    read: (c: Config) => c.budget.maxUsdPerPersonMonth,
  },
  {
    key: "DEVCREW_PERSON_MAX_PROJECTS",
    group: "people",
    label: "Projects per person",
    help: "How many projects one person who signed in with GitHub may have on the screen at once.",
    unit: "count",
    min: 1,
    max: 50,
    read: (c: Config) => c.limits.person.maxProjects,
  },
  {
    key: "DEVCREW_PERSON_MAX_REPO_MB",
    group: "people",
    label: "Largest repository a person may copy",
    help: "The biggest GitHub repository, in MB as GitHub counts it, that one person who signed in with GitHub may copy here.",
    unit: "mb",
    min: 10,
    max: 5000,
    read: (c: Config) => c.limits.person.maxRepoMb,
  },
] as const;

export type AdjustableKey = (typeof ADJUSTABLE)[number]["key"];

export interface SettingView {
  key: AdjustableKey;
  group: "money" | "steps" | "people";
  label: string;
  help: string;
  unit: "usd" | "fraction" | "count" | "mb";
  min: number;
  max: number;
  value: number;
  default: number;
  /**
   * Where the value comes from: "page", changed on the Settings page (it wins over the others); "environment", set
   * outside DevCrew (Coolify, Docker or the shell); "file", .env; "default".
   */
  source: "page" | "environment" | "file" | "default";
  /** For a value changed on the page: what it would be without that change, and where that would come from. */
  without?: { value: number; source: "environment" | "file" | "default" };
}

/** The adjustable settings as they stand, with their defaults and where each value comes from. */
export function adjustableSettings(
  envFile = ".env",
  started: Record<string, string | undefined> = startupEnv,
  overrides: Readonly<Record<string, string>> = {},
): SettingView[] {
  const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const current = parseConfig({ ...fromFile, ...started, ...overrides });
  const beneath = parseConfig({ ...fromFile, ...started });
  const defaults = parseConfig({});
  return ADJUSTABLE.map((s) => {
    const below = started[s.key]?.trim() ? "environment" : fromFile[s.key]?.trim() ? "file" : "default";
    const onPage = overrides[s.key] !== undefined;
    return {
      key: s.key,
      group: s.group,
      label: s.label,
      help: s.help,
      unit: s.unit,
      min: s.min,
      max: s.max,
      value: s.read(current),
      default: s.read(defaults),
      source: onPage ? "page" : below,
      ...(onPage ? { without: { value: s.read(beneath), source: below } } : {}),
    };
  });
}

/**
 * The page's changes as they will be after `changes`: a number sets a limit, null takes the page's change away
 * (so .env, the environment or the default applies again). Refuses, changing nothing, a key that is not adjustable,
 * a value out of its range or not whole where it must be, or a result the config would reject (a per-review limit
 * above the monthly one). Pure apart from reading .env; the caller keeps the result (src/setting-overrides.ts).
 */
export function changedOverrides(
  envFile: string,
  current: Readonly<Record<string, string>>,
  changes: Record<string, unknown>,
  started: Record<string, string | undefined> = startupEnv,
): Record<string, string> {
  const problems: string[] = [];
  const next: Record<string, string> = { ...current };
  for (const [key, raw] of Object.entries(changes)) {
    const setting = ADJUSTABLE.find((s) => s.key === key);
    if (!setting) {
      problems.push(`${key} cannot be changed from the screen`);
      continue;
    }
    if (raw === null) {
      delete next[setting.key];
      continue;
    }
    const value = typeof raw === "number" ? raw : Number.NaN;
    if (!Number.isFinite(value) || value < setting.min || value > setting.max) {
      problems.push(`${setting.label} must be between ${setting.min} and ${setting.max}`);
      continue;
    }
    const whole = setting.unit === "count" || setting.unit === "mb";
    if (whole && !Number.isInteger(value)) {
      problems.push(`${setting.label} must be a whole number`);
      continue;
    }
    next[setting.key] = String(whole ? value : Math.round(value * 100) / 100);
  }
  if (problems.length > 0) throw new ConfigError(problems);
  // The whole configuration, as the screen will read it, must still be valid.
  reloadConfigFor(envFile, next, started);
  return next;
}

/** reloadConfig with a given start environment, for changedOverrides' check. */
function reloadConfigFor(envFile: string, overrides: Readonly<Record<string, string>>, started: Record<string, string | undefined>): Config {
  const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  return parseConfig({ ...fromFile, ...started, ...overrides });
}

/**
 * The text of a .env file with some values set, or removed (null). Every other
 * line, comment and line ending is kept. Pure.
 */
export function editEnvText(text: string, changes: Partial<Record<string, number | string | null>>): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let lines = text === "" ? [] : text.split(/\r?\n/);
  for (const [key, value] of Object.entries(changes)) {
    const isKey = (line: string) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line);
    if (value === null || value === undefined) {
      lines = lines.filter((line) => !isKey(line));
      continue;
    }
    const line = `${key}=${value}`;
    const at = lines.findIndex(isKey);
    if (at >= 0) {
      lines[at] = line;
      lines = lines.filter((other, i) => i === at || !isKey(other));
    } else {
      // Before a trailing blank line, so the file keeps ending with a newline.
      const end = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
      lines.splice(end, 0, line);
    }
  }
  return lines.join(newline);
}

/**
 * Writes checked changes to the .env file, only if the whole configuration is
 * still valid with them, as the next run will read it. Never logs the file.
 */
function writeEnvChanges(envFile: string, changes: Partial<Record<string, number | string | null>>, started: Record<string, string | undefined>): void {
  const before = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  const after = editEnvText(before, changes);
  parseConfig({ ...parseEnv(after), ...started });
  // Written beside it and renamed, so a crash never leaves half a file.
  const temporary = `${envFile}.devcrew-tmp`;
  writeFileSync(temporary, after);
  renameSync(temporary, envFile);
}

// ---- Keys and tokens a person may set from the screen ------------------------

/**
 * The keys and tokens the screen can set (added 2026-11-19 at Abdulrahman's
 * request). They are write-only there: the screen learns whether each is set
 * and, for a secret, its last four characters, never the value. Where requests
 * go (the API addresses, the database) is still edited in .env by hand, except
 * Langfuse's address, which only makes sense with its keys.
 */
export const KEYS = [
  {
    key: "ANTHROPIC_API_KEY",
    label: "Anthropic API key",
    help: "From console.anthropic.com, billed per token. Used when DevCrew pays per token (DEVCREW_AUTH=api_key).",
    kind: "secret",
  },
  {
    key: "CLAUDE_CODE_OAUTH_TOKEN",
    label: "Claude plan token",
    help: "From `claude setup-token`. Used when DevCrew runs on your own Claude plan (DEVCREW_AUTH=subscription). Without it, this computer's Claude Code login is used.",
    kind: "secret",
  },
  {
    key: "DEVCREW_GITHUB_TOKEN",
    label: "GitHub token",
    help: "A fine-grained token for the repositories DevCrew works with: Issues and Actions: read, and Contents and Pull requests: read and write. Needed for private repositories, and to open a draft pull request after you type yes: DevCrew then pushes a new branch with it and opens the draft. DevCrew never merges with it.",
    kind: "secret",
  },
  {
    key: "LANGFUSE_HOST",
    label: "Langfuse address",
    help: "Your own Langfuse, for traces of reviews. Set the address and both keys, or none. A change applies after the screen is restarted.",
    kind: "url",
  },
  { key: "LANGFUSE_PUBLIC_KEY", label: "Langfuse public key", help: "From your Langfuse project's settings.", kind: "secret" },
  { key: "LANGFUSE_SECRET_KEY", label: "Langfuse secret key", help: "From your Langfuse project's settings.", kind: "secret" },
] as const;

export type KeyName = (typeof KEYS)[number]["key"];

export interface KeyView {
  key: KeyName;
  label: string;
  help: string;
  kind: "secret" | "url";
  set: boolean;
  /** For a secret, its last four characters ("…ABCD"), never more; for an address, the address. */
  shown: string | null;
  /** "environment": set outside .env (shell, Docker), so it cannot be changed here. */
  source: "none" | "file" | "environment";
  /** Something the person should know about this key, in plain words. */
  note?: string;
}

/** A secret is one unbroken run of the characters keys and tokens are made of. */
const SECRET_TEXT = /^[A-Za-z0-9._~+/=:-]+$/;
/** An http(s) address with no spaces, quotes or anything after the path. */
const ADDRESS = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/;

/** Whether each key is set, where it comes from, and which way DevCrew pays for Claude. Never a value. */
export function keySettings(envFile = ".env", started: Record<string, string | undefined> = startupEnv): { auth: "api_key" | "subscription"; keys: KeyView[] } {
  const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const current = parseConfig({ ...fromFile, ...started });
  const overridden = Boolean(started.DEVCREW_ANTHROPIC_API_KEY?.trim() || fromFile.DEVCREW_ANTHROPIC_API_KEY?.trim());
  return {
    auth: current.auth.mode,
    keys: KEYS.map((k) => {
      const fromShell = started[k.key]?.trim();
      const value = fromShell || fromFile[k.key]?.trim() || undefined;
      return {
        key: k.key,
        label: k.label,
        help: k.help,
        kind: k.kind,
        set: value !== undefined,
        shown: value === undefined ? null : k.kind === "url" ? value : mask(value),
        source: fromShell ? "environment" : value !== undefined ? "file" : "none",
        ...(k.key === "ANTHROPIC_API_KEY" && overridden
          ? { note: "DEVCREW_ANTHROPIC_API_KEY is also set in .env or the shell, and DevCrew uses it instead of this one." }
          : {}),
      };
    }),
  };
}

/**
 * Sets one key in .env, or removes it (null). Refuses, without writing, a name
 * that is not in KEYS, a key set outside .env, text a key never holds, or a
 * result the config would reject (Langfuse half set). No message ever holds
 * the value.
 */
export function updateKey(
  envFile: string,
  key: unknown,
  value: unknown,
  started: Record<string, string | undefined> = startupEnv,
): ReturnType<typeof keySettings> {
  const spec = KEYS.find((k) => k.key === key);
  if (!spec) throw new KeyError(`${String(key).slice(0, 60)} cannot be set from the screen.`);
  if (started[spec.key]?.trim()) {
    throw new KeyError(`The ${spec.label} is set outside .env (in the shell or Docker), so it cannot be changed here.`);
  }
  let clean: string | null = null;
  if (value !== null) {
    if (typeof value !== "string" || value.trim() === "") throw new KeyError(`Paste the ${spec.label} first, or use Remove.`);
    clean = value.trim();
    if (clean.length > 512) throw new KeyError(`That is longer than any ${spec.label} (512 characters at most).`);
    if (spec.kind === "secret" && !SECRET_TEXT.test(clean)) {
      throw new KeyError(`That ${spec.label} has characters a key never has (spaces, quotes, # and the like). Copy it again, with nothing around it.`);
    }
    if (spec.kind === "url" && !ADDRESS.test(clean)) throw new KeyError(`The ${spec.label} must be an address like http://localhost:3100.`);
  }
  try {
    writeEnvChanges(envFile, { [spec.key]: clean }, started);
  } catch (error) {
    // The whole configuration would be invalid (Langfuse half set): say why, without the .env advice.
    if (error instanceof ConfigError) throw new KeyError(`Not saved: ${error.problems.join("; ")}.`);
    throw error;
  }
  return keySettings(envFile, started);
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
      "ANTHROPIC_API_KEY (or DEVCREW_ANTHROPIC_API_KEY) is required (or set DEVCREW_AUTH=subscription to use your Claude plan for local runs)",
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
    web: { ...config.web, password: config.web.password ? "set (never shown)" : "not set (no sign-in)" },
    githubApp: config.githubApp
      ? { ...config.githubApp, clientSecret: mask(config.githubApp.clientSecret), tokenKey: "set (never shown)" }
      : "not set up (no sign-in with GitHub)",
    langfuse: config.langfuse
      ? { ...config.langfuse, secretKey: mask(config.langfuse.secretKey) }
      : "not configured",
    github: {
      ...config.github,
      token: config.github.token ? mask(config.github.token) : "not set (public repositories only, and open-pr cannot open pull requests)",
    },
  };
}
