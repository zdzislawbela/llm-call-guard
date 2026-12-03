/** The few parts of the Anthropic Messages API this library touches. Structural on purpose: the official
 * `@anthropic-ai/sdk` client fits `ModelClient` as it is (test/sdk-compat.ts checks that), and a test can pass a
 * fake with no SDK, network or key at all. */

/** The token counts every Messages API reply carries. */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** Server tools the model ran: each web search has a fee of its own. */
  server_tool_use?: { web_search_requests?: number | null } | null;
}

export interface ModelReply {
  content: ReadonlyArray<{ type: string; text?: string }>;
  stop_reason: string | null;
  usage: Usage;
  model?: string;
  /** The SDK puts Anthropic's request id here; quote it when you ask their support about one call. */
  _request_id?: string | null;
}

/** A Messages API request body. Anything beyond these fields (system, temperature, tools...) passes through. */
export interface ModelRequest {
  model: string;
  max_tokens: number;
  messages: unknown[];
  [field: string]: unknown;
}

export interface ModelClient {
  messages: {
    // The body type has no index signature: the SDK's own param interfaces have none, and a method parameter is
    // compared both ways, so `new Anthropic()` fits without a cast.
    create(body: { model: string; max_tokens: number; messages: unknown[] }, options?: { timeout?: number; signal?: AbortSignal }): PromiseLike<unknown>;
  };
}
