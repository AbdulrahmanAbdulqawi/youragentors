// The one place that calls Claude, through the Claude Agent SDK.
//
// The Librarian gets no tools at all: it cannot read files, run commands or
// reach the network. It sees only the prompt we build. That is how
// "suggest-only" and "repo content is data" are enforced, not just requested.

import { query } from "@anthropic-ai/claude-agent-sdk";

export interface ModelRequest {
  apiKey: string;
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
  costUsd: number;
  apiDurationMs: number;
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
      env: {
        // The subprocess gets the host environment (PATH and so on) plus the
        // key from our config; the config module stays the only place that
        // interprets environment variables.
        ...process.env,
        ANTHROPIC_API_KEY: request.apiKey,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: MAX_OUTPUT_TOKENS,
        CLAUDE_AGENT_SDK_CLIENT_APP: "devcrew/0.1.0",
      },
    },
  });

  for await (const message of run) {
    if (message.type !== "result") continue;

    const usage = Object.values(message.modelUsage);
    const inputTokens = usage.reduce(
      (sum, u) => sum + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
      0,
    );
    const outputTokens = usage.reduce((sum, u) => sum + u.outputTokens, 0);

    if (message.subtype !== "success" || message.is_error) {
      const reason =
        message.subtype === "error_max_budget_usd"
          ? `the run hit its budget cap of $${request.maxUsd.toFixed(4)}`
          : message.subtype === "success"
            ? message.result
            : `${message.subtype}${"errors" in message ? `: ${message.errors.join("; ")}` : ""}`;
      throw new ModelError(`Model call failed: ${reason}`, message.total_cost_usd);
    }
    return {
      text: message.result.trim(),
      inputTokens,
      outputTokens,
      costUsd: message.total_cost_usd,
      apiDurationMs: message.duration_api_ms,
    };
  }
  throw new ModelError("Model call ended without a result");
};
