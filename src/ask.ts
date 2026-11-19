// The ask command: retrieve chunks, answer only from them with file:line
// citations, say "I don't know" when retrieval is weak, and log every run.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { type CallModel, MAX_OUTPUT_TOKENS, ModelError, type ModelTool } from "./agent.ts";
import { allowanceForRun, BudgetError, planRun, spentThisMonth } from "./budget.ts";
import { priceFor, utf8Bytes } from "./pricing.ts";
import type { Tracer } from "./trace.ts";
import { type Config, requireCredentials } from "./config.ts";
import { type Db, logRun } from "./db.ts";
import type { Embedder } from "./embed.ts";
import {
  buildPrompt,
  formatChunks,
  type Citation,
  DONT_KNOW,
  isGrounded,
  parseCitations,
  saysDontKnow,
} from "./prompt.ts";
import { type Hit, IDENTIFIER_KEYWORD_WEIGHT, keywordQuery, retrieve } from "./retrieve.ts";

/** The search tool as the model sees it. Reviewers use the same definition. */
export const searchTool = (run: (query: string) => Promise<string>): ModelTool => ({
  name: "search",
  description:
    "Search the indexed repository for more chunks. Give a short query: a few words, or an identifier, class, function or file name. Returns numbered chunks you can cite.",
  input: { query: z.string().min(1).max(300) },
  run: (args) => run(String(args.query)),
});

/** New chunks returned to the model per search, at most. */
const SEARCH_RESULTS = 6;
/** The most bytes one search result may hold; the budget plan relies on it. */
const SEARCH_BYTES = 9000;

export type Outcome =
  /** Answered, and every citation points into a retrieved chunk. */
  | "answered"
  /** The model said the chunks do not contain the answer. */
  | "dont_know"
  /** Retrieval was too weak to ask the model at all. No model call, no cost. */
  | "weak_retrieval"
  /** The model answered without valid citations, so the answer was withheld. */
  | "ungrounded";

export interface AskResult {
  question: string;
  answer: string;
  outcome: Outcome;
  citations: Citation[];
  /** Citations the model wrote that do not match any retrieved chunk. */
  invalidCitations: Citation[];
  /** Every chunk the model was shown: the first retrieval plus its own searches. */
  hits: Hit[];
  /** The extra searches the model ran, in order. */
  searches: string[];
  /** The budget plan made before the model call; undefined when none was made. */
  budget?: {
    /** The most this run could cost with every search and full output on every turn. */
    worstCaseUsd: number;
    /** Searches this run was allowed; fewer than configured when the cap is tight. */
    searchesAllowed: number;
    searchesConfigured: number;
    /** False when the model has no list price here and the dearest one was assumed. */
    priceKnown: boolean;
  };
  topSimilarity: number;
  inputTokens: number;
  outputTokens: number;
  /**
   * With an API key this is what the call cost. On a subscription nothing is
   * billed per call: it is the SDK's estimate of the API-equivalent price.
   */
  costUsd: number;
  /** Which credential the SDK reports it used; undefined when no call was made. */
  credentialSource?: string;
  /** The models the SDK reports the call ran on; undefined when no call was made. */
  modelsUsed?: string[];
  durationMs: number;
}

export interface AskDeps {
  db: Db;
  embed: Embedder;
  config: Config;
  callModel: CallModel;
  /** Injected in tests; defaults to the real pgvector search. */
  search?: typeof retrieve;
  /** Sends each run to Langfuse; absent when tracing is not configured. */
  tracer?: Tracer;
}

export async function ask(deps: AskDeps, repo: string, question: string): Promise<AskResult> {
  const { db, embed, config, callModel } = deps;
  const started = Date.now();
  const base = { kind: "ask", repo, detail: { question, model: config.model, auth: config.auth.mode } };
  const traceBase = { name: "ask", repo, model: config.model, startedAt: started, input: question };

  const finish = async (
    partial: Omit<AskResult, "question" | "durationMs">,
  ): Promise<AskResult> => {
    const result = { question, ...partial, durationMs: Date.now() - started };
    await logRun(db, {
      ...base,
      durationMs: result.durationMs,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUsd: result.costUsd,
      ok: true,
      detail: {
        ...base.detail,
        outcome: result.outcome,
        topSimilarity: Number(result.topSimilarity.toFixed(4)),
        citations: result.citations,
        invalidCitations: result.invalidCitations,
        searches: result.searches,
        budget: result.budget,
        chunksShown: result.hits.length,
        answer: result.answer,
        modelsUsed: result.modelsUsed,
      },
    });
    await deps.tracer?.({
      ...traceBase,
      endedAt: Date.now(),
      output: result.answer,
      ok: true,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUsd: result.costUsd,
      metadata: {
        auth: config.auth.mode,
        outcome: result.outcome,
        searches: result.searches.length,
        search_queries: result.searches.join(" | ") || undefined,
        chunks_shown: result.hits.length,
        citations: result.citations.length,
        worst_case_usd: result.budget?.worstCaseUsd,
      },
    });
    return result;
  };

  // Fail before any work if the credentials are missing or the month is used up.
  const credentials = requireCredentials(config);
  const maxUsd = allowanceForRun(config.budget, await spentThisMonth(db));

  const hits = await (deps.search ?? retrieve)(db, embed, repo, question, config.retrieval.topK);
  const topSimilarity = Math.max(0, ...hits.map((hit) => hit.similarity));
  const nothing = { citations: [], invalidCitations: [], hits, searches: [], topSimilarity, inputTokens: 0, outputTokens: 0, costUsd: 0 };

  // Two signs of weak retrieval. The similarity floor only catches gibberish:
  // this embedding model scores unrelated text almost as high as related text.
  // The useful sign is lexical: none of the best chunks contains a single
  // keyword of the question, so the repository very likely does not cover it.
  const noKeywordOverlap =
    keywordQuery(question) !== "" && !hits.some((hit) => hit.keywordMatch);
  if (hits.length === 0 || topSimilarity < config.retrieval.minSimilarity || noKeywordOverlap) {
    return finish({ ...nothing, outcome: "weak_retrieval", answer: DONT_KNOW });
  }

  const boundary = randomBytes(6).toString("hex");

  // Decide before any model call how many searches this run can afford. The
  // worst case is worked out from what we are about to send; if all the
  // configured searches would not fit under the cap, the run gets fewer, and
  // if not even the bare question fits, planRun refuses it.
  const { price, known } = priceFor(config.model);
  const shape = {
    allowanceUsd: maxUsd,
    price,
    searchBytes: SEARCH_BYTES,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxSearches: config.retrieval.maxSearches,
  };
  const sized = (searches: number) => {
    const p = buildPrompt(question, hits, boundary, searches);
    return { prompt: p, promptBytes: utf8Bytes(p.system) + utf8Bytes(p.user) };
  };
  // The prompt mentions the search limit, so its size is settled in two steps.
  const plan = planRun({ ...shape, promptBytes: sized(shape.maxSearches).promptBytes });
  const maxSearches = plan.searches;
  const { prompt } = sized(maxSearches);
  const budget = {
    worstCaseUsd: Number(plan.worstCaseUsd.toFixed(4)),
    searchesAllowed: maxSearches,
    searchesConfigured: config.retrieval.maxSearches,
    priceKnown: known,
  };

  // The model's one tool: search the same index again with its own words.
  // Read-only. Every chunk it returns joins `hits`, so the citation check
  // below covers exactly what the model was shown and nothing else.
  const searches: string[] = [];
  const runSearch = async (query: string): Promise<string> => {
    if (searches.length >= maxSearches) {
      return "Search limit reached. Answer from the chunks you have, or say you don't know.";
    }
    searches.push(query);
    const found = await (deps.search ?? retrieve)(
      db,
      embed,
      repo,
      query,
      config.retrieval.topK,
      IDENTIFIER_KEYWORD_WEIGHT,
    );
    const seen =new Set(hits.map((hit) => `${hit.path}:${hit.startLine}`));
    // Take new chunks while they fit in SEARCH_BYTES: the budget plan counted
    // on no search result being larger than that.
    const fresh: Hit[] = [];
    for (const hit of found) {
      if (seen.has(`${hit.path}:${hit.startLine}`)) continue;
      if (utf8Bytes(formatChunks([...fresh, hit], boundary)) > SEARCH_BYTES) break;
      fresh.push(hit);
      if (fresh.length === SEARCH_RESULTS) break;
    }
    hits.push(...fresh);
    return fresh.length > 0
      ? formatChunks(fresh, boundary)
      : "No new chunks for that query. Try different words, or answer from what you have.";
  };

  let response;
  try {
    response = await callModel({
      credentials,
      model: config.model,
      ...prompt,
      maxUsd,
      tools: maxSearches > 0 ? { maxCalls: maxSearches, list: [searchTool(runSearch)], resultBytes: SEARCH_BYTES } : undefined,
    });
  } catch (error) {
    // A failed call can still have cost money; it counts against the month.
    await logRun(db, {
      ...base,
      durationMs: Date.now() - started,
      costUsd: error instanceof ModelError ? error.costUsd : 0,
      ok: false,
      detail: { ...base.detail, error: (error as Error).message, searches, budget },
    });
    await deps.tracer?.({
      ...traceBase,
      endedAt: Date.now(),
      output: (error as Error).message,
      ok: false,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: error instanceof ModelError ? error.costUsd : 0,
      metadata: { auth: config.auth.mode, outcome: "error", searches: searches.length },
    });
    throw error;
  }

  const usage = {
    hits,
    searches,
    budget,
    topSimilarity,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
    costUsd: response.costUsd,
    credentialSource: response.credentialSource,
    modelsUsed: response.modelsUsed,
  };
  const all = parseCitations(response.text);
  const citations = all.filter((citation) => isGrounded(citation, hits));
  const invalidCitations = all.filter((citation) => !isGrounded(citation, hits));

  if (saysDontKnow(response.text)) {
    return finish({ ...usage, outcome: "dont_know", answer: response.text, citations: [], invalidCitations });
  }
  if (citations.length === 0) {
    // An answer nobody can check is not an answer. Withhold it.
    return finish({
      ...usage,
      outcome: "ungrounded",
      answer: `${DONT_KNOW} (The model's answer had no citation that matches the retrieved chunks, so it was withheld.)`,
      citations,
      invalidCitations,
    });
  }
  return finish({ ...usage, outcome: "answered", answer: response.text, citations, invalidCitations });
}

export { BudgetError };
