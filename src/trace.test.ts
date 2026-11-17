import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createReviewTracer,
  createTracer,
  type ReviewStep,
  type ReviewTrace,
  reviewToOtlp,
  type RunTrace,
  toOtlp,
} from "./trace.ts";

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
  assert.equal(createReviewTracer(undefined), undefined);
});

const step = (name: string, over: Partial<ReviewStep> = {}): ReviewStep => ({
  name,
  startedAt: 1_700_000_000_100,
  endedAt: 1_700_000_020_100,
  ok: true,
  input: `${name} review`,
  output: "[]",
  inputTokens: 4000,
  outputTokens: 200,
  costUsd: 0.05,
  metadata: { findings: 0 },
  ...over,
});

const review: ReviewTrace = {
  repo: "reelhub",
  model: "claude-opus-5-5",
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_025_000,
  input: "main (aaaaaaa) -> feature (bbbbbbb): 2 files, +10 -1",
  output: "# Review",
  ok: false,
  metadata: { issues: 1 },
  reviewers: [
    step("correctness"),
    step("security", { endedAt: 1_700_000_008_100, costUsd: 0.07, inputTokens: 5000 }),
    step("tests", { ok: false, output: "FAILED: over the cap" }),
  ],
  synthesizer: step("synthesizer", {
    startedAt: 1_700_000_020_100,
    endedAt: 1_700_000_020_102,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  }),
};

test("a review becomes one trace: a root, a generation per reviewer, a span for the synthesizer", () => {
  const ids = { trace: Buffer.alloc(16, 1), spans: [2, 3, 4, 5, 6].map((n) => Buffer.alloc(8, n)) };
  const spans = reviewToOtlp(review, ids).resourceSpans[0]!.scopeSpans[0]!.spans;
  const get = (span: (typeof spans)[number], key: string) =>
    span.attributes.find((a) => a.key === key)?.value.stringValue;

  assert.deepEqual(spans.map((s) => s.name), [
    "crew.review",
    "review.correctness",
    "review.security",
    "review.tests",
    "review.synthesizer",
  ]);
  assert.ok(spans.every((s) => s.traceId === "01".repeat(16)));
  assert.equal(new Set(spans.map((s) => s.spanId)).size, 5);
  const [root, correctness, security, tests, synthesizer] = spans as [
    (typeof spans)[0], (typeof spans)[0], (typeof spans)[0], (typeof spans)[0], (typeof spans)[0],
  ];
  assert.equal("parentSpanId" in root, false);
  for (const child of [correctness, security, tests, synthesizer]) {
    assert.equal((child as { parentSpanId?: string }).parentSpanId, root.spanId);
    assert.equal(get(child, "langfuse.trace.name"), "crew.review");
  }

  // The root: the whole review, with the totals.
  assert.equal(get(root, "langfuse.session.id"), "reelhub");
  assert.equal(get(root, "langfuse.observation.output"), '"# Review"');
  assert.equal(get(root, "langfuse.observation.metadata.duration_ms"), "25000");
  assert.equal(get(root, "langfuse.observation.metadata.input_tokens"), "13000");
  assert.equal(Number(get(root, "langfuse.observation.metadata.cost_usd")).toFixed(2), "0.17");
  assert.equal(root.status.code, 2);

  // A reviewer: a generation with its own times, tokens and cost.
  assert.equal(get(security, "langfuse.observation.type"), "generation");
  assert.equal(get(security, "langfuse.observation.model.name"), "claude-opus-5-5");
  assert.equal(security.startTimeUnixNano, "1700000000100000000");
  assert.equal(security.endTimeUnixNano, "1700000008100000000");
  assert.deepEqual(JSON.parse(get(security, "langfuse.observation.usage_details")!), { input: 5000, output: 200, total: 5200 });
  assert.deepEqual(JSON.parse(get(security, "langfuse.observation.cost_details")!), { total: 0.07 });
  assert.equal(get(security, "langfuse.observation.metadata.duration_ms"), "8000");
  assert.deepEqual([correctness.status.code, tests.status.code], [1, 2]);

  // The synthesizer calls no model, so it is a plain span with nothing billed.
  assert.equal(get(synthesizer, "langfuse.observation.type"), "span");
  assert.equal(get(synthesizer, "langfuse.observation.model.name"), undefined);
  assert.equal(get(synthesizer, "langfuse.observation.usage_details"), undefined);
  assert.equal(get(synthesizer, "langfuse.observation.metadata.cost_usd"), "0");
  assert.equal(get(synthesizer, "langfuse.observation.metadata.duration_ms"), "2");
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
