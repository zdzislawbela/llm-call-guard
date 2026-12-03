import type { Usage } from "./types.ts";

/** USD per 1M tokens: [input, output, cache read]. A cache write (5 minutes) costs 1.25 times input.
 * Checked on https://platform.claude.com/docs/en/about-claude/pricing on 2026-11-22. Prices change: pass your own
 * table to `createGuard({ prices })` rather than trusting a library's copy. */
export type PriceTable = Record<string, readonly [input: number, output: number, cacheRead: number]>;

export const DEFAULT_PRICES: PriceTable = {
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-haiku-4-5": [1, 5, 0.1],
};

/** USD per web search (10 USD per 1000), on top of the tokens. */
const WEB_SEARCH_USD = 0.01;

/** What one reply cost in USD, or null for a model missing from the table: an unknown price must show as
 * unknown, not as free. A dated id ("claude-haiku-4-5-20251001") costs the same as its alias. */
export function costOf(model: string, usage: Usage, prices: PriceTable = DEFAULT_PRICES): number | null {
  const price = prices[model] ?? prices[model.replace(/-\d{8}$/, "")];
  if (!price) return null;
  const [input, output, cacheRead] = price;
  const micro =
    usage.input_tokens * input +
    usage.output_tokens * output +
    (usage.cache_read_input_tokens ?? 0) * cacheRead +
    (usage.cache_creation_input_tokens ?? 0) * input * 1.25 +
    (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD * 1e6;
  // Whole micro-dollars: sums over a month stay exact.
  return Math.round(micro) / 1e6;
}

/** Every token the reply billed, the number a token budget counts. */
export const tokensOf = (u: Usage): number =>
  u.input_tokens + u.output_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
