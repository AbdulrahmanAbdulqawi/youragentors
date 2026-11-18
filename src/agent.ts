// The one place that calls Claude, through the Claude Agent SDK.
//
// An agent gets none of the SDK's built-in tools: it cannot read files, run
// commands or reach the network. The only tools it may have are the ones a
// caller defines and passes in here, each a plain function that returns text
// (the Librarian's `search`, a reviewer's `read_file`). That is how
// "suggest-only" and "repo content is data" are enforced, not just requested.

import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import type { z } from "zod";
import type { Credentials } from "./config.ts";
import { costOf, maxTokens, priceFor, utf8Bytes } from "./pricing.ts";

/** A read-only tool the model may call. It returns the text the model sees. */
export interface ModelTool {
  name: string;
  description: string;
  /** The tool's arguments, as zod types by name. */
  input: Record<string, z.ZodType>;
  run: (args: Record<string, unknown>) => Promise<string>;
}

export interface ModelRequest {
  credentials: Credentials;
  model: string;
  system: string;
  user: string;
  /** Hard cap for this call, in USD. */
  maxUsd: number;
  /** When set, the model may make up to `maxCalls` tool calls in total. */
  tools?: {
    maxCalls: number;
    list: ModelTool[];
  };
  /** Output limit per turn, when a caller plans for more than MAX_OUTPUT_TOKENS. */
  maxOutputTokens?: number;
}

const TOOL_SERVER = "devcrew";
export const TOOL_LIMIT_REACHED =
  "Tool limit reached: you have no tool calls left. Finish from what you have.";

export interface ModelResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Billed cost with an API key; an API-equivalent estimate on a subscription. */
  costUsd: number;
  apiDurationMs: number;
  /** The credential the SDK says it used, e.g. "ANTHROPIC_API_KEY" or "oauth". */
  credentialSource?: string;
  /** The models the SDK reports this call ran on, from its per-model usage. */
  modelsUsed?: string[];
  /** What each of those models cost, as the SDK reports it. */
  costByModel?: Record<string, number>;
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

/**
 * Checks that a call ran on the model it asked for. The budget priced that
 * model and the review names it, so a call that did not run on it stops the
 * run instead of being logged under the wrong name. The SDK reports usage per
 * model by plain name, and does some small helper work of its own on Haiku:
 * a Haiku call reports ["claude-haiku-5-5"], a Sonnet call
 * ["claude-haiku-5-5", "claude-sonnet-5-5"]. Another model is allowed only
 * when its list price is no higher than the requested one's, so the budget
 * still holds; one with no known price is not.
 */
export function checkModelsUsed(requested: string, used: string[], costUsd = 0): void {
  const asked = priceFor(requested).price;
  const dearer = used.filter((model) => {
    if (model === requested) return false;
    const { price, known } = priceFor(model);
    return !known || price.input > asked.input || price.output > asked.output;
  });
  if (used.includes(requested) && dearer.length === 0) return;
  const ran = used.length > 0 ? used.join(", ") : "no model";
  throw new ModelError(
    used.includes(requested)
      ? `Model call failed: asked for ${requested}, but the SDK also used ${dearer.join(", ")}, which costs more or has no known price. Its answer was not used.`
      : `Model call failed: asked for ${requested}, but the SDK reports the call ran on ${ran}. Its answer was not used.`,
    costUsd,
  );
}

/**
 * The model's output limit per turn. Thinking counts as output, so this bounds
 * what one turn can cost; budget.ts uses it to work out a run's worst case.
 */
export const MAX_OUTPUT_TOKENS = 3000;

/**
 * Tokens the SDK may add to a request beyond what we send: the tool
 * definition and its own framing. Measured at under 1,000.
 */
const SDK_OVERHEAD_TOKENS = 3000;

/**
 * The subprocess environment: the host's (PATH and so on), with every
 * Anthropic credential removed and then exactly one put back. Without the
 * removal a stray ANTHROPIC_API_KEY in the shell would silently win over the
 * subscription, or the other way round.
 */
function subprocessEnv(credentials: Credentials, maxOutputTokens: number): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  // Every CLAUDE* and ANTHROPIC* variable goes, not only the credentials. When
  // DevCrew is started from inside another Claude Code session (an editor, the
  // desktop app), that session's variables otherwise reach this subprocess and
  // change how it runs: measured at about 9,000 extra tokens on every tool
  // round, nine times the cost of the same call from a plain terminal.
  for (const name of Object.keys(env)) {
    // DevCrew's own name for the key goes too: the subprocess gets the key
    // only as ANTHROPIC_API_KEY, set below.
    if (/^(claude|anthropic|devcrew_anthropic)/i.test(name)) delete env[name];
  }
  if (credentials.mode === "api_key") env.ANTHROPIC_API_KEY = credentials.apiKey;
  // Subscription without a token: the SDK falls back to this machine's Claude Code login.
  else if (credentials.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = credentials.oauthToken;
  env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxOutputTokens);
  env.CLAUDE_AGENT_SDK_CLIENT_APP = "devcrew/0.1.0";
  return env;
}

export const callClaude: CallModel = async (request) => {
  const tools = request.tools && request.tools.list.length > 0 ? request.tools : undefined;
  const { price } = priceFor(request.model);
  const outputLimit = request.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
  const abort = new AbortController();
  /** Bytes of everything we have put in front of the model so far. */
  let sentBytes = utf8Bytes(request.system) + utf8Bytes(request.user);
  let toolCalls = 0;
  const toolServer = tools
    ? createSdkMcpServer({
        name: TOOL_SERVER,
        tools: tools.list.map((definition) =>
          tool(definition.name, definition.description, definition.input, async (args) => {
            // The limit is enforced here, not left to the prompt: the budget
            // plan counted on at most this many tool results.
            toolCalls++;
            const text =
              toolCalls > tools.maxCalls
                ? TOOL_LIMIT_REACHED
                : await definition.run(args as Record<string, unknown>);
            sentBytes += utf8Bytes(text);
            return { content: [{ type: "text" as const, text }] };
          }),
        ),
      })
    : undefined;

  const run = query({
    prompt: request.user,
    options: {
      model: request.model,
      systemPrompt: request.system,
      tools: [], // no built-in tools
      mcpServers: toolServer ? { [TOOL_SERVER]: toolServer } : {},
      allowedTools: tools ? tools.list.map((t) => `mcp__${TOOL_SERVER}__${t.name}`) : [],
      // One turn per tool call plus the turn that answers: the same count the
      // worst-case estimate in budget.ts is built on.
      maxTurns: tools ? tools.maxCalls + 1 : 1,
      maxBudgetUsd: request.maxUsd,
      permissionMode: "dontAsk", // anything not pre-approved is denied
      settingSources: [], // ignore CLAUDE.md and settings files on this machine
      // Nothing from the account or the machine may reach the Librarian. On a
      // subscription login the SDK otherwise attaches the account's claude.ai
      // connectors (mail, documents, payments...) after the first turn: about
      // 160,000 tokens of tool definitions per round, and tools that have no
      // business near untrusted repository content, callable or not.
      strictMcpConfig: true, // only the MCP server passed above
      settings: { disableClaudeAiConnectors: true },
      skills: [],
      plugins: [],
      persistSession: false,
      abortController: abort,
      env: subprocessEnv(request.credentials, outputLimit),
    },
  });

  let credentialSource: string | undefined;
  // The SDK checks `maxBudgetUsd` only between turns, and cannot know what a
  // turn should have contained. We can: we know every byte we sent. So each
  // turn is checked as it arrives, and the run is stopped at the first turn
  // that is larger than our own content explains, or once the estimated cost
  // passes the cap. This limits a runaway to one turn; the check before the
  // run (budget.ts) is what keeps a normal run under the cap.
  const turns = new Set<string>();
  let spentUsd = 0;
  const stop = (reason: string): never => {
    abort.abort();
    throw new ModelError(`Model call stopped: ${reason}`, spentUsd);
  };

  for await (const message of run) {
    if (message.type === "system" && message.subtype === "init") {
      credentialSource = message.apiKeySource;
    }
    if (message.type === "assistant" && !turns.has(message.message.id)) {
      turns.add(message.message.id);
      const u = message.message.usage;
      const turn = {
        input: u.input_tokens ?? 0,
        cacheWrite: u.cache_creation_input_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0,
        output: u.output_tokens ?? 0,
      };
      spentUsd += costOf(turn, price);
      const received = turn.input + turn.cacheWrite + turn.cacheRead;
      // Our content, the model's own earlier output, and the SDK's framing.
      const explained =
        maxTokens(sentBytes) + (turns.size - 1) * outputLimit + SDK_OVERHEAD_TOKENS;
      if (received > explained) {
        stop(
          `turn ${turns.size} sent ${received} input tokens, but DevCrew's own content accounts for at ` +
            `most ${explained}. Something else is being added to the request. Estimated cost so far ` +
            `$${spentUsd.toFixed(4)}.`,
        );
      }
      if (spentUsd > request.maxUsd) {
        stop(
          `the estimated cost reached $${spentUsd.toFixed(4)}, over the cap of ` +
            `$${request.maxUsd.toFixed(4)}, after ${turns.size} turn(s).`,
        );
      }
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
            : `the run hit its budget cap of $${request.maxUsd.toFixed(4)} after ${inputTokens} input and ` +
              `${outputTokens} output tokens (estimated $${costUsd.toFixed(4)})`
          : message.subtype === "success"
            ? message.result
            : `${message.subtype}${"errors" in message ? `: ${message.errors.join("; ")}` : ""}`;
      throw new ModelError(`Model call failed: ${reason}`, costUsd);
    }
    const modelsUsed = Object.keys(message.modelUsage).sort();
    checkModelsUsed(request.model, modelsUsed, costUsd);
    return {
      text: message.result.trim(),
      inputTokens,
      outputTokens,
      costUsd,
      apiDurationMs: message.duration_api_ms,
      credentialSource,
      modelsUsed,
      costByModel: Object.fromEntries(Object.entries(message.modelUsage).map(([model, u]) => [model, u.costUSD])),
    };
  }
  throw new ModelError("Model call ended without a result");
};
