// Tracing to a self-hosted Langfuse, over its OpenTelemetry endpoint with
// plain fetch: one HTTP request per run, no SDK and no extra dependency.
//
// Tracing is an observer. It must never change what a run does, so every
// failure here is reported as a warning and swallowed.
//
// Traces carry the question and the answer, and an answer quotes the indexed
// repository. That is acceptable only because Langfuse is self-hosted: point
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

/** A tracer for the configured Langfuse, or undefined when tracing is off. */
export function createTracer(
  langfuse: Config["langfuse"],
  warn: (message: string) => void = (message) => console.error(message),
): Tracer | undefined {
  if (!langfuse) return undefined;
  const url = `${langfuse.host.replace(/\/+$/, "")}/api/public/otel/v1/traces`;
  const authorization = `Basic ${Buffer.from(`${langfuse.publicKey}:${langfuse.secretKey}`).toString("base64")}`;

  return async (trace) => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authorization,
          // Without this, Langfuse may show the trace up to 10 minutes late.
          "x-langfuse-ingestion-version": "4",
        },
        body: JSON.stringify(toOtlp(trace)),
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
