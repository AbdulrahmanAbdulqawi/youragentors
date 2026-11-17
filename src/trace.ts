// Tracing to a self-hosted Langfuse, over its OpenTelemetry endpoint with
// plain fetch: one HTTP request per run, no SDK and no extra dependency.
//
// Tracing is an observer. It must never change what a run does, so every
// failure here is reported as a warning and swallowed.
//
// Traces carry the question and the answer, and an answer quotes the indexed
// repository; a review's trace carries its findings, which quote the change.
// That is acceptable only because Langfuse is self-hosted: point
// LANGFUSE_HOST at an instance you run, not at someone else's.

import { randomBytes } from "node:crypto";
import type { Config } from "./config.ts";

export interface RunTrace {
  /** The command: "ask". */
  name: string;
  repo: string;
  model: string;
  startedAt: number;
  endedAt: number;
  input: string;
  output: string;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Small values worth filtering on: outcome, searches, auth mode... */
  metadata: Record<string, string | number | boolean | undefined>;
}

export type Tracer = (trace: RunTrace) => Promise<void>;

type Attribute = { key: string; value: { stringValue: string } };

const attributes = (values: Record<string, string | number | boolean | undefined>): Attribute[] =>
  Object.entries(values)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([key, value]) => ({ key, value: { stringValue: String(value) } }));

const nanos = (ms: number): string => `${BigInt(Math.round(ms)) * 1_000_000n}`;

/** The OTLP/HTTP JSON body for one run: a root span and one generation under it. */
export function toOtlp(trace: RunTrace, ids = { trace: randomBytes(16), root: randomBytes(8), generation: randomBytes(8) }) {
  const traceId = ids.trace.toString("hex");
  const rootId = ids.root.toString("hex");
  const shared = {
    "langfuse.trace.name": `librarian.${trace.name}`,
    "langfuse.session.id": trace.repo,
  };
  const metadata = Object.fromEntries(
    Object.entries({ repo: trace.repo, ...trace.metadata }).map(([key, value]) => [
      `langfuse.observation.metadata.${key}`,
      value,
    ]),
  );
  const span = (
    spanId: string,
    parentSpanId: string | undefined,
    name: string,
    values: Record<string, string | number | boolean | undefined>,
  ) => ({
    traceId,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind: 1,
    startTimeUnixNano: nanos(trace.startedAt),
    endTimeUnixNano: nanos(trace.endedAt),
    attributes: attributes({ ...shared, ...values }),
    status: { code: trace.ok ? 1 : 2 },
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ "service.name": "devcrew" }) },
        scopeSpans: [
          {
            scope: { name: "devcrew", version: "0.1.0" },
            spans: [
              span(rootId, undefined, `librarian.${trace.name}`, {
                "langfuse.observation.type": "span",
                "langfuse.observation.input": JSON.stringify(trace.input),
                "langfuse.observation.output": JSON.stringify(trace.output),
                ...metadata,
              }),
              span(ids.generation.toString("hex"), rootId, trace.model, {
                "langfuse.observation.type": "generation",
                "langfuse.observation.model.name": trace.model,
                "langfuse.observation.input": JSON.stringify(trace.input),
                "langfuse.observation.output": JSON.stringify(trace.output),
                "langfuse.observation.usage_details": JSON.stringify({
                  input: trace.inputTokens,
                  output: trace.outputTokens,
                  total: trace.inputTokens + trace.outputTokens,
                }),
                "langfuse.observation.cost_details": JSON.stringify({ total: trace.costUsd }),
                ...metadata,
              }),
            ],
          },
        ],
      },
    ],
  };
}

/** One part of a review: a reviewer (a model call) or the synthesizer (plain code). */
export interface ReviewStep {
  /** "correctness", "security", "tests" or "synthesizer". */
  name: string;
  /** The reviewer's own model, when it differs from the review's; absent for the synthesizer. */
  model?: string;
  startedAt: number;
  endedAt: number;
  ok: boolean;
  input: string;
  output: string;
  /** Zero for the synthesizer, which calls no model. */
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  metadata: Record<string, string | number | boolean | undefined>;
}

export interface ReviewTrace {
  repo: string;
  model: string;
  startedAt: number;
  endedAt: number;
  /** What was reviewed: the refs and the size of the change, not the diff. */
  input: string;
  /** The review as Markdown. */
  output: string;
  ok: boolean;
  metadata: Record<string, string | number | boolean | undefined>;
  reviewers: ReviewStep[];
  synthesizer: ReviewStep;
}

export type ReviewTracer = (trace: ReviewTrace) => Promise<void>;

/**
 * The OTLP/HTTP JSON body for one review: a root span, a generation for each
 * reviewer and a plain span for the synthesizer, each with its own times,
 * tokens and cost.
 */
export function reviewToOtlp(
  trace: ReviewTrace,
  ids: { trace: Buffer; spans: Buffer[] } = {
    trace: randomBytes(16),
    spans: Array.from({ length: trace.reviewers.length + 2 }, () => randomBytes(8)),
  },
) {
  const traceId = ids.trace.toString("hex");
  const [rootId, ...stepIds] = ids.spans.map((id) => id.toString("hex"));
  const shared = { "langfuse.trace.name": "crew.review", "langfuse.session.id": trace.repo };
  const metadata = (values: Record<string, string | number | boolean | undefined>) =>
    Object.fromEntries(Object.entries(values).map(([key, value]) => [`langfuse.observation.metadata.${key}`, value]));
  const usage = (step: { inputTokens: number; outputTokens: number; costUsd: number }) => ({
    "langfuse.observation.usage_details": JSON.stringify({
      input: step.inputTokens,
      output: step.outputTokens,
      total: step.inputTokens + step.outputTokens,
    }),
    "langfuse.observation.cost_details": JSON.stringify({ total: step.costUsd }),
  });

  const stepSpan = (step: ReviewStep, spanId: string, generation: boolean) => ({
    traceId,
    spanId,
    parentSpanId: rootId,
    name: `review.${step.name}`,
    kind: 1,
    startTimeUnixNano: nanos(step.startedAt),
    endTimeUnixNano: nanos(step.endedAt),
    attributes: attributes({
      ...shared,
      "langfuse.observation.type": generation ? "generation" : "span",
      ...(generation ? { "langfuse.observation.model.name": step.model ?? trace.model, ...usage(step) } : {}),
      "langfuse.observation.input": JSON.stringify(step.input),
      "langfuse.observation.output": JSON.stringify(step.output),
      ...metadata({
        repo: trace.repo,
        duration_ms: step.endedAt - step.startedAt,
        input_tokens: step.inputTokens,
        output_tokens: step.outputTokens,
        cost_usd: step.costUsd,
        ...step.metadata,
      }),
    }),
    status: { code: step.ok ? 1 : 2 },
  });

  const steps = [...trace.reviewers, trace.synthesizer];
  const totals = {
    inputTokens: steps.reduce((sum, s) => sum + s.inputTokens, 0),
    outputTokens: steps.reduce((sum, s) => sum + s.outputTokens, 0),
    costUsd: steps.reduce((sum, s) => sum + s.costUsd, 0),
  };
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ "service.name": "devcrew" }) },
        scopeSpans: [
          {
            scope: { name: "devcrew", version: "0.1.0" },
            spans: [
              {
                traceId,
                spanId: rootId,
                name: "crew.review",
                kind: 1,
                startTimeUnixNano: nanos(trace.startedAt),
                endTimeUnixNano: nanos(trace.endedAt),
                attributes: attributes({
                  ...shared,
                  "langfuse.observation.type": "span",
                  "langfuse.observation.input": JSON.stringify(trace.input),
                  "langfuse.observation.output": JSON.stringify(trace.output),
                  ...metadata({
                    repo: trace.repo,
                    duration_ms: trace.endedAt - trace.startedAt,
                    input_tokens: totals.inputTokens,
                    output_tokens: totals.outputTokens,
                    cost_usd: totals.costUsd,
                    ...trace.metadata,
                  }),
                }),
                status: { code: trace.ok ? 1 : 2 },
              },
              ...trace.reviewers.map((step, i) => stepSpan(step, stepIds[i]!, true)),
              stepSpan(trace.synthesizer, stepIds[trace.reviewers.length]!, false),
            ],
          },
        ],
      },
    ],
  };
}

/** A tracer for the configured Langfuse, or undefined when tracing is off. */
export function createTracer(
  langfuse: Config["langfuse"],
  warn: (message: string) => void = (message) => console.error(message),
): Tracer | undefined {
  const send = sender(langfuse, warn);
  return send && ((trace) => send(toOtlp(trace)));
}

/** The same for reviews: one trace per review, a span per reviewer and one for the synthesizer. */
export function createReviewTracer(
  langfuse: Config["langfuse"],
  warn: (message: string) => void = (message) => console.error(message),
): ReviewTracer | undefined {
  const send = sender(langfuse, warn);
  return send && ((trace) => send(reviewToOtlp(trace)));
}

/** Posts one OTLP body. Never throws: a tracing failure is a warning. */
function sender(
  langfuse: Config["langfuse"],
  warn: (message: string) => void,
): ((body: unknown) => Promise<void>) | undefined {
  if (!langfuse) return undefined;
  const url = `${langfuse.host.replace(/\/+$/, "")}/api/public/otel/v1/traces`;
  const authorization = `Basic ${Buffer.from(`${langfuse.publicKey}:${langfuse.secretKey}`).toString("base64")}`;

  return async (body) => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authorization,
          // Without this, Langfuse may show the trace up to 10 minutes late.
          "x-langfuse-ingestion-version": "4",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        warn(`[trace] Langfuse refused the trace: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      }
    } catch (error) {
      warn(`[trace] could not reach Langfuse at ${langfuse.host}: ${(error as Error).message}`);
    }
  };
}
