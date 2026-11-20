// The one place that calls Claude, through the Claude Agent SDK.
//
// An agent gets none of the SDK's built-in tools: it cannot read files, run
// commands or reach the network. The only tools it may have are the ones a
// caller defines and passes in here, each a plain function that returns text
// (the Librarian's `search`, a reviewer's `read_file`). That is how
// "suggest-only" and "repo content is data" are enforced, not just requested.

import { createSdkMcpServer, query, type SDKMessage, tool } from "@anthropic-ai/claude-agent-sdk";
import type { z } from "zod";
import { TurnLedger } from "./budget.ts";
import type { Credentials } from "./config.ts";
import { priceFor, utf8Bytes } from "./pricing.ts";

/** A read-only tool the model may call. It returns the text the model sees. */
export interface ModelTool {
  name: string;
  description: string;
  /** The tool's arguments, as zod types by name. */
  input: Record<string, z.ZodType>;
  run: (args: Record<string, unknown>) => Promise<string>;
  /** The most bytes this tool's answer can hold, when less than the request's `resultBytes`. */
  maxResultBytes?: number;
}

export interface ModelRequest {
  credentials: Credentials;
  model: string;
  system: string;
  user: string;
  /** Hard cap for this call, in USD. */
  maxUsd: number;
  /**
   * When set, the model may make up to `maxCalls` tool calls in total, as long
   * as the money lasts: each answer goes back only while the turn that reads
   * it still fits the cap (TurnLedger).
   */
  tools?: {
    maxCalls: number;
    list: ModelTool[];
    /** The most bytes one tool answer may hold. The check before each tool call relies on it. */
    resultBytes: number;
  };
  /** Output limit per turn, when a caller plans for more than MAX_OUTPUT_TOKENS. */
  maxOutputTokens?: number;
  /**
   * Told after each turn what the call has spent so far, and whether the model
   * has been told to finish early, for the person watching (src/activity.ts).
   */
  onProgress?: (progress: { spentUsd: number; told?: "budget" | "tool limit" }) => void;
}

const TOOL_SERVER = "devcrew";
export const TOOL_LIMIT_REACHED =
  "Tool limit reached: you have no tool calls left. Finish from what you have.";
export const BUDGET_REACHED =
  "Budget reached: there is money left for your final reply only. Make no more tool calls; reply now from what you have.";
/** Added to the answer of the last tool call the ceiling allows. */
export const LAST_TOOL_CALL = "\n\n[DevCrew: that was your last tool call. Make no more; give your final reply now.]";

/** Bytes counted for one tool's definition (its argument schema and framing) on top of its name and description. */
const TOOL_DEFINITION_BYTES = 400;

/** How long a tool call waits for the turn that made it to report its real output. */
const TURN_WAIT_MS = 10_000;

/** A tool call's answer, or why the call must stop; `budget` when it is because the money ran out. */
export type ToolAnswer = { text: string } | { stop: string; budget: boolean };

/** Whether a tool answer told the model to finish early, and why (v4 item B5). */
export function toldToFinish(answer: string): "budget" | "tool limit" | undefined {
  if (answer === BUDGET_REACHED) return "budget";
  if (answer === TOOL_LIMIT_REACHED || answer.endsWith(LAST_TOOL_CALL)) return "tool limit";
  return undefined;
}

/** The most bytes a tool's answer may hold: its own bound when it has a smaller one, else the request's. */
export const answerBound = (tool: Pick<ModelTool, "maxResultBytes">, requestBytes: number): number =>
  Math.min(tool.maxResultBytes ?? requestBytes, requestBytes);

/**
 * Answers one tool call (decision D12). The tool runs only while the call is
 * within the ceiling and the turn that reads its answer, at its worst, still
 * fits the cap, with room for one refusal beside it (a second call made in
 * the same turn). Otherwise the model is told to finish, when the turn
 * reading that fits; and when not even that fits, the call must stop. Room is
 * held before the tool runs, so calls answered side by side cannot both take it.
 */
export async function answerToolCall(
  ledger: TurnLedger,
  call: { name: string; number: number; maxCalls: number; resultBytes: number },
  run: () => Promise<string>,
): Promise<ToolAnswer> {
  const last = call.number === call.maxCalls;
  const room = call.resultBytes + (last ? utf8Bytes(LAST_TOOL_CALL) : 0);
  if (call.number <= call.maxCalls && ledger.fits(room + utf8Bytes(BUDGET_REACHED), 2)) {
    ledger.reserve(room);
    const text = await run();
    const bytes = utf8Bytes(text);
    if (bytes > call.resultBytes) {
      return {
        budget: false,
        stop:
          `the ${call.name} tool answered with ${bytes} bytes, more than the ${call.resultBytes} its budget check ` +
          "allowed for. That is a bug in DevCrew's tool, so the call was stopped rather than risk the cap.",
      };
    }
    const answer = last ? text + LAST_TOOL_CALL : text;
    ledger.settle(room, utf8Bytes(answer));
    return { text: answer };
  }
  const refusal = call.number > call.maxCalls ? TOOL_LIMIT_REACHED : BUDGET_REACHED;
  if (ledger.fits(utf8Bytes(refusal))) {
    ledger.reserve(utf8Bytes(refusal));
    return { text: refusal };
  }
  return {
    budget: true,
    stop:
      `the budget has no room for another turn: up to $${ledger.spentBoundUsd().toFixed(4)} spent of the ` +
      `$${ledger.maxUsd.toFixed(4)} cap after ${ledger.turns} turn(s), and the model was still calling tools.`,
  };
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
  /** The models the SDK reports this call ran on, from its per-model usage. */
  modelsUsed?: string[];
  /** What each of those models cost, as the SDK reports it. */
  costByModel?: Record<string, number>;
  /**
   * Set when the model was told to finish before it chose to: the money for
   * more turns ran out ("budget"), or it reached its tool-call ceiling. Its
   * reply may then leave work undone (v4 item B5).
   */
  finishedEarly?: "budget" | "tool limit";
}

export class ModelError extends Error {
  /** What the failed call still cost, so it can be logged against the budget. */
  readonly costUsd: number;
  /** True when the call stopped because its money ran out, not because something went wrong. */
  readonly budget: boolean;
  constructor(message: string, costUsd = 0, budget = false) {
    super(message);
    this.name = "ModelError";
    this.costUsd = costUsd;
    this.budget = budget;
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
  // Everything DevCrew puts in front of the model: the prompt, the tools'
  // definitions, then each tool answer as it goes back.
  const ledger = new TurnLedger({
    maxUsd: request.maxUsd,
    price,
    outputLimit,
    promptBytes:
      utf8Bytes(request.system) +
      utf8Bytes(request.user) +
      (tools?.list ?? []).reduce((sum, t) => sum + utf8Bytes(t.name) + utf8Bytes(t.description) + TOOL_DEFINITION_BYTES, 0),
  });
  /** Why a tool call stopped the run, once one has. */
  let stoppedBy: { reason: string; budget: boolean } | undefined;
  /** What the model was told when it was asked to finish early. */
  let finishedEarly: ModelResponse["finishedEarly"];
  // Resolved when the running turn reports its real output (message_delta).
  let turnFinished: Promise<void> = Promise.resolve();
  let finishTurn = (): void => {};
  const waitForTurn = async (): Promise<void> => {
    // Let the stream's waiting messages be read first: a turn's start always
    // arrives before the tool calls it makes (measured 2026-11-19).
    await new Promise((resolve) => setImmediate(resolve));
    if (ledger.lastTurnFinished) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([turnFinished, new Promise((resolve) => (timer = setTimeout(resolve, TURN_WAIT_MS)))]);
    clearTimeout(timer);
  };
  let toolCalls = 0;
  const toolServer = tools
    ? createSdkMcpServer({
        name: TOOL_SERVER,
        tools: tools.list.map((definition) =>
          tool(definition.name, definition.description, definition.input, async (args) => {
            // The ceiling and the cap are enforced here, not left to the prompt.
            const number = ++toolCalls;
            await waitForTurn();
            const answer: ToolAnswer = stoppedBy
              ? { stop: stoppedBy.reason, budget: stoppedBy.budget }
              : await answerToolCall(
                  ledger,
                  { name: definition.name, number, maxCalls: tools.maxCalls, resultBytes: answerBound(definition, tools.resultBytes) },
                  () => definition.run(args as Record<string, unknown>),
                );
            if ("stop" in answer) {
              stoppedBy ??= { reason: answer.stop, budget: answer.budget };
              abort.abort();
              return { content: [{ type: "text" as const, text: "Stopped." }], isError: true };
            }
            const told = toldToFinish(answer.text);
            if (told === "budget" || (told && !finishedEarly)) finishedEarly = told;
            return { content: [{ type: "text" as const, text: answer.text }] };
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
      // One turn per tool call, the turn that answers, and one more to read a
      // refusal. Money is held turn by turn by the ledger, not by this count.
      maxTurns: tools ? tools.maxCalls + 2 : 1,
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
      // The stream's own events carry each turn's real usage: the assistant
      // messages only carry the output counted when the turn began.
      includePartialMessages: true,
      abortController: abort,
      env: subprocessEnv(request.credentials, outputLimit),
    },
  });

  let credentialSource: string | undefined;
  // The SDK checks `maxBudgetUsd` only between turns, and cannot know what a
  // turn should have contained. We can: we know every byte we sent. So each
  // turn is checked as it starts, and the run is stopped at the first turn
  // that is larger than our own content explains (the ledger's bound would
  // no longer hold), or once its real cost passes the cap. The tool handler
  // above is what keeps a normal run under the cap.
  const stop = (reason: string, budget = false): never => {
    abort.abort();
    throw new ModelError(`Model call stopped: ${reason}`, ledger.spentBoundUsd(), budget);
  };

  try {
    for await (const message of run) {
      if (message.type === "system" && message.subtype === "init") {
        credentialSource = message.apiKeySource;
      }
      if (message.type === "stream_event" && message.parent_tool_use_id === null) {
        const event = message.event;
        if (event.type === "message_start") {
          const u = event.message.usage;
          const bound = ledger.nextInputTokens();
          const turn = {
            input: u.input_tokens ?? 0,
            cacheWrite: u.cache_creation_input_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0,
          };
          turnFinished = new Promise((resolve) => (finishTurn = resolve));
          if (!ledger.startTurn(turn)) {
            stop(
              `turn ${ledger.turns} sent ${turn.input + turn.cacheWrite + turn.cacheRead} input tokens, but ` +
                `DevCrew's own content accounts for at most ${bound}. Something else is being added to the ` +
                `request. Cost so far up to $${ledger.spentBoundUsd().toFixed(4)}.`,
            );
          }
        } else if (event.type === "message_delta") {
          ledger.finishTurn(event.usage.output_tokens ?? 0);
          finishTurn();
          request.onProgress?.({ spentUsd: ledger.spentUsd(), ...(finishedEarly ? { told: finishedEarly } : {}) });
          if (ledger.spentUsd() > request.maxUsd) {
            stop(
              `the cost reached $${ledger.spentUsd().toFixed(4)}, over the cap of ` +
                `$${request.maxUsd.toFixed(4)}, after ${ledger.turns} turn(s).`,
              true,
            );
          }
        }
      }
      if (stoppedBy) stop(stoppedBy.reason, stoppedBy.budget);
      if (message.type === "result") return { ...readResult(request, message, credentialSource), ...(finishedEarly ? { finishedEarly } : {}) };
    }
  } catch (error) {
    // A tool call that stops the run aborts the SDK, which then throws an error of its own.
    if (stoppedBy && !(error instanceof ModelError)) {
      throw new ModelError(`Model call stopped: ${stoppedBy.reason}`, ledger.spentBoundUsd(), stoppedBy.budget);
    }
    throw error;
  }
  if (stoppedBy) throw new ModelError(`Model call stopped: ${stoppedBy.reason}`, ledger.spentBoundUsd(), stoppedBy.budget);
  throw new ModelError("Model call ended without a result");
};

/** The SDK's final message as a response, or a ModelError with what the call cost. */
function readResult(
  request: ModelRequest,
  message: Extract<SDKMessage, { type: "result" }>,
  credentialSource: string | undefined,
): ModelResponse {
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
    // The SDK's own cap counts as money running out only when tokens were really used.
    const budget = message.subtype === "error_max_budget_usd" && inputTokens + outputTokens > 0;
    throw new ModelError(`Model call failed: ${reason}`, costUsd, budget);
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
