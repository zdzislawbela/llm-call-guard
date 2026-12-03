import test from "node:test";
import assert from "node:assert/strict";
import { costOf, tokensOf } from "../src/index.ts";

test("cost per call: input, output, cache reads and writes, web searches", () => {
  assert.equal(costOf("claude-haiku-4-5", { input_tokens: 1_000_000, output_tokens: 0 }), 1);
  assert.equal(costOf("claude-haiku-4-5", { input_tokens: 1000, output_tokens: 200 }), 0.002);
  const full = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000, server_tool_use: { web_search_requests: 2 } };
  // 1000*1 + 100*5 + 10000*0.1 + 2000*1*1.25 + 2 searches * 0.01 USD
  assert.equal(costOf("claude-haiku-4-5", full), 0.025);
  assert.equal(tokensOf(full), 13_100);
});

test("a dated model id costs as its alias; an unknown model is null, not free", () => {
  const u = { input_tokens: 1000, output_tokens: 200 };
  assert.equal(costOf("claude-haiku-4-5-20251001", u), costOf("claude-haiku-4-5", u));
  assert.equal(costOf("some-other-model", u), null);
  assert.equal(costOf("my-model", u, { "my-model": [2, 4, 0] }), 0.0028, "your own price table");
});
