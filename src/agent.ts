// The one place that calls Claude, through the Claude Agent SDK.
//
// The Librarian gets no tools at all: it cannot read files, run commands or
// reach the network. It sees only the prompt we build. That is how
// "suggest-only" and "repo content is data" are enforced, not just requested.

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Credentials } from "./config.ts";

export interface ModelRequest {
  credentials: Credentials;
  model: string;
  system: string;
  user: string;
  /** Hard cap for this call, in USD. */
  maxUsd: number;
}

export interface ModelResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Billed cost with an API key; an API-equivalent estimate on a subscription. */
  costUsd: number;
  apiDurationMs: number;
  /** The credential the SDK says it used, e.g. "ANTHROPIC_API_KEY" or "oauth". */
  credentialSource?: string;
}

export class ModelError extends Error {
  /** What the failed call still cost, so it can be logged against the budget. */
  readonly costUsd: number;
  constructor(message: string, costUsd = 0) {
    super(message);
    this.name = "ModelError";
    this.costUsd = costUsd;
  }
}

export type CallModel = (request: ModelRequest) => Promise<ModelResponse>;

/** Thinking counts as output, so this bounds what a single answer can cost. */
const MAX_OUTPUT_TOKENS = "4000";

/**
 * The subprocess environment: the host's (PATH and so on), with every
 * Anthropic credential removed and then exactly one put back. Without the
 * removal a stray ANTHROPIC_API_KEY in the shell would silently win over the
 * subscription, or the other way round.
 */
function subprocessEnv(credentials: Credentials): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    delete env[name];
  }
  if (credentials.mode === "api_key") env.ANTHROPIC_API_KEY = credentials.apiKey;
  // Subscription without a token: the SDK falls back to this machine's Claude Code login.
  else if (credentials.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = credentials.oauthToken;
  env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = MAX_OUTPUT_TOKENS;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = "devcrew/0.1.0";
  return env;
}

export const callClaude: CallModel = async (request) => {
  const run = query({
    prompt: request.user,
    options: {
      model: request.model,
      systemPrompt: request.system,
      tools: [], // no built-in tools
      mcpServers: {},
      maxTurns: 1,
      maxBudgetUsd: request.maxUsd,
      permissionMode: "dontAsk", // anything not pre-approved is denied
      settingSources: [], // ignore CLAUDE.md and settings files on this machine
      persistSession: false,
      env: subprocessEnv(request.credentials),
    },
  });

  let credentialSource: string | undefined;
  for await (const message of run) {
    if (message.type === "system" && message.subtype === "init") {
      credentialSource = message.apiKeySource;
    }
    if (message.type !== "result") continue;

    const usage = Object.values(message.modelUsage);
    const inputTokens = usage.reduce(
      (sum, u) => sum + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
      0,
    );
    const outputTokens = usage.reduce((sum, u) => sum + u.outputTokens, 0);
    // The cost of the tokens this call used. Not `total_cost_usd`: that has
    // been seen to arrive as $5.27 on a call that used no tokens at all, and
    // the log must only count what a run really consumed.
    const costUsd = usage.reduce((sum, u) => sum + u.costUSD, 0);

    if (message.subtype !== "success" || message.is_error) {
      const noTokens = inputTokens + outputTokens === 0;
      const reason =
        message.subtype === "error_max_budget_usd"
          ? noTokens
            ? `the SDK stopped the run for exceeding its $${request.maxUsd.toFixed(4)} cap, but no tokens were ` +
              `used (the SDK reported $${message.total_cost_usd.toFixed(4)}, which is not this run's cost). ` +
              "Nothing was spent. Run the command again."
            : `the run hit its budget cap of $${request.maxUsd.toFixed(4)}`
          : message.subtype === "success"
            ? message.result
            : `${message.subtype}${"errors" in message ? `: ${message.errors.join("; ")}` : ""}`;
      throw new ModelError(`Model call failed: ${reason}`, costUsd);
    }
    return {
      text: message.result.trim(),
      inputTokens,
      outputTokens,
      costUsd,
      apiDurationMs: message.duration_api_ms,
      credentialSource,
    };
  }
  throw new ModelError("Model call ended without a result");
};
