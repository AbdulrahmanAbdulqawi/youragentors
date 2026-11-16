// List prices and token estimates, used to bound a run's cost before and
// while it runs. Pure: no I/O.
//
// These are estimates for guarding, not for billing: the cost that is logged
// comes from the SDK's own per-model usage.

export interface Price {
  /** USD per million tokens. */
  input: number;
  output: number;
  /** Writing tokens to the 1-hour prompt cache, which the SDK uses: 2x input. */
  cacheWrite: number;
  cacheRead: number;
}

const price = (input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheWrite: input * 2,
  cacheRead,
});

/** Anthropic list prices per million tokens, as of 2026-11. */
const PRICES: Record<string, Price> = {
  "claude-fable-5-2": price(8, 40, 0.2),
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01),
};

/** The dearest known model: the safe assumption for one we have no price for. */
const FALLBACK = PRICES["claude-fable-5-2"]!;

export function priceFor(model: string): { price: Price; known: boolean } {
  const found = PRICES[model];
  return found ? { price: found, known: true } : { price: FALLBACK, known: false };
}

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * An upper bound on the tokens in a text. Code and English run near 3.5 bytes
 * per token and Arabic near 2.5; 2 bytes per token overestimates all of them,
 * which is the direction a spending guard should err in.
 */
export const maxTokens = (bytes: number): number => Math.ceil(bytes / 2);

export interface Usage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export const costOf = (usage: Usage, p: Price): number =>
  (usage.input * p.input +
    usage.cacheWrite * p.cacheWrite +
    usage.cacheRead * p.cacheRead +
    usage.output * p.output) /
  1_000_000;
