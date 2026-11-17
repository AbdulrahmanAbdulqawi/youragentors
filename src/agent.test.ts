import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModelsUsed, ModelError } from "./agent.ts";

test("a call must have run on the model it asked for", () => {
  assert.doesNotThrow(() => checkModelsUsed("claude-haiku-5-5", ["claude-haiku-5-5"]));

  const wrong = () => checkModelsUsed("claude-haiku-5-5", ["claude-opus-5-5"], 0.12);
  assert.throws(wrong, ModelError);
  assert.throws(wrong, /asked for claude-haiku-5-5, but the SDK reports the call ran on claude-opus-5-5\. Its answer was not used\./);
  try {
    wrong();
  } catch (error) {
    assert.equal((error as ModelError).costUsd, 0.12, "what it cost is still logged");
  }
  assert.throws(() => checkModelsUsed("claude-sonnet-5-5", []), /ran on no model/);
});

test("the SDK's own helper work on a cheaper model is allowed; a dearer or unknown extra model is not", () => {
  // Seen on real Sonnet calls: the SDK does small helper work of its own on Haiku.
  assert.doesNotThrow(() => checkModelsUsed("claude-sonnet-5-5", ["claude-haiku-5-5", "claude-sonnet-5-5"]));
  assert.doesNotThrow(() => checkModelsUsed("claude-opus-5-5", ["claude-haiku-5-5", "claude-opus-5-5"]));

  assert.throws(
    () => checkModelsUsed("claude-sonnet-5-5", ["claude-opus-5-5", "claude-sonnet-5-5"]),
    /asked for claude-sonnet-5-5, but the SDK also used claude-opus-5-5, which costs more or has no known price/,
    "the budget priced Sonnet, so Opus work could break it",
  );
  assert.throws(() => checkModelsUsed("claude-haiku-5-5", ["claude-haiku-5-5", "claude-next"]), /also used claude-next/);
  assert.throws(
    () => checkModelsUsed("claude-sonnet-5-5", ["claude-haiku-5-5"]),
    /asked for claude-sonnet-5-5, but the SDK reports the call ran on claude-haiku-5-5/,
    "the helper alone is not the requested model",
  );
});
