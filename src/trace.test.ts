import assert from "node:assert/strict";
import { test } from "node:test";
import { createTracer, type RunTrace, toOtlp } from "./trace.ts";

const run: RunTrace = {
  name: "ask",
  repo: "aama",
  model: "claude-opus-5-5",
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_009_500,
  input: "Which port?",
  output: "Port 4321 [serve.mjs:24].",
  ok: true,
  inputTokens: 6000,
  outputTokens: 150,
  costUsd: 0.0512,
  metadata: { outcome: "answered", searches: 1, withheld: undefined },
};

test("a run becomes a root span with one generation under it", () => {
  const ids = { trace: Buffer.alloc(16, 1), root: Buffer.alloc(8, 2), generation: Buffer.alloc(8, 3) };
  const spans = toOtlp(run, ids).resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.length, 2);
  const [root, generation] = spans as [(typeof spans)[0], (typeof spans)[0]];
  const get = (span: typeof root, key: string) =>
    span.attributes.find((a) => a.key === key)?.value.stringValue;

  assert.equal(root.traceId, "01".repeat(16));
  assert.equal(root.spanId, "02".repeat(8));
  assert.equal("parentSpanId" in root, false);
  assert.equal((generation as { parentSpanId?: string }).parentSpanId, root.spanId);
  assert.equal(root.startTimeUnixNano, "1700000000000000000");
  assert.equal(root.endTimeUnixNano, "1700000009500000000");

  assert.equal(get(root, "langfuse.trace.name"), "librarian.ask");
  assert.equal(get(root, "langfuse.session.id"), "aama");
  assert.equal(get(root, "langfuse.observation.input"), '"Which port?"');
  assert.equal(get(root, "langfuse.observation.metadata.outcome"), "answered");
  assert.equal(get(root, "langfuse.observation.metadata.searches"), "1");
  assert.equal(get(root, "langfuse.observation.metadata.withheld"), undefined);

  assert.equal(get(generation, "langfuse.observation.type"), "generation");
  assert.equal(get(generation, "langfuse.observation.model.name"), "claude-opus-5-5");
  assert.deepEqual(JSON.parse(get(generation, "langfuse.observation.usage_details")!), {
    input: 6000,
    output: 150,
    total: 6150,
  });
  assert.deepEqual(JSON.parse(get(generation, "langfuse.observation.cost_details")!), { total: 0.0512 });
});

test("a failed run is marked as an error", () => {
  const spans = toOtlp({ ...run, ok: false }).resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.ok(spans.every((span) => span.status.code === 2));
});

test("no tracer when Langfuse is not configured", () => {
  assert.equal(createTracer(undefined), undefined);
});

test("the tracer posts to the OTLP endpoint with basic auth and never throws", async () => {
  const realFetch = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  const warnings: string[] = [];
  const langfuse = { host: "http://localhost:3100/", publicKey: "pk-lf-x", secretKey: "sk-lf-y" };
  try {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await createTracer(langfuse, (m) => warnings.push(m))!(run);
    assert.equal(calls[0]!.url, "http://localhost:3100/api/public/otel/v1/traces");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Basic ${Buffer.from("pk-lf-x:sk-lf-y").toString("base64")}`);
    assert.equal(headers["x-langfuse-ingestion-version"], "4");
    assert.equal(warnings.length, 0);

    // A refusal and an unreachable host are warnings, not errors.
    globalThis.fetch = (async () => new Response("bad key", { status: 401 })) as typeof fetch;
    await createTracer(langfuse, (m) => warnings.push(m))!(run);
    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    await createTracer(langfuse, (m) => warnings.push(m))!(run);
    assert.match(warnings[0]!, /HTTP 401 bad key/);
    assert.match(warnings[1]!, /could not reach Langfuse.*ECONNREFUSED/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
