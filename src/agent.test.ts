import assert from "node:assert/strict";
import { test } from "node:test";
import { checkModelsUsed, ModelError } from "./agent.ts";

test("a call must have run on exactly the model it asked for", () => {
  assert.doesNotThrow(() => checkModelsUsed("claude-haiku-5-5", ["claude-haiku-5-5"]));

  const wrong = () => checkModelsUsed("claude-haiku-5-5", ["claude-opus-5-5"], 0.12);
  assert.throws(wrong, ModelError);
  assert.throws(wrong, /asked for claude-haiku-5-5, but the SDK reports the call ran on claude-opus-5-5\. Its answer was not used\./);
  try {
    wrong();
  } catch (error) {
    assert.equal((error as ModelError).costUsd, 0.12, "what it cost is still logged");
  }

  assert.throws(() => checkModelsUsed("claude-sonnet-5-5", ["claude-haiku-5-5", "claude-sonnet-5-5"]), /ran on claude-haiku-5-5, claude-sonnet-5-5/, "an extra model is not allowed either");
  assert.throws(() => checkModelsUsed("claude-sonnet-5-5", []), /ran on no model/);
});
