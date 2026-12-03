import type { ModelClient, ModelReply, ModelRequest, Usage } from "../src/index.ts";

/** A model that plays a script: each call takes the next step, a reply or an error to throw. No network, no key,
 * no cost: CI never reaches the paid API. Every request is kept for the asserts. */
export type Step = ModelReply | { throw: unknown } | ((req: ModelRequest) => ModelReply);

export function fakeModel(steps: Step[]) {
  const requests: { body: ModelRequest; timeout?: number }[] = [];
  const client: ModelClient = {
    messages: {
      async create(body, options) {
        requests.push({ body, timeout: options?.timeout });
        const step = steps.shift();
        if (!step) throw new Error("fake model: no step left");
        if (typeof step === "function") return step(body);
        if ("throw" in step) throw step.throw;
        return step;
      },
    },
  };
  return { client, requests, left: () => steps.length };
}

const USAGE: Usage = { input_tokens: 1000, output_tokens: 200 };

export const json = (value: unknown, usage: Usage = USAGE, id = "req_1"): ModelReply => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  stop_reason: "end_turn",
  usage,
  _request_id: id,
});

export const text = (t: string, stop: string | null = "end_turn", usage: Usage = USAGE): ModelReply => ({
  content: [{ type: "text", text: t }],
  stop_reason: stop,
  usage,
});

/** The shapes the SDK throws: an APIError carries `status` and the body as `error`. */
export const apiError = (status: number, message: string, body: unknown = null) =>
  Object.assign(new Error(message), { status, error: body });

export const noCredit = () =>
  apiError(400, "400 credit balance is too low", { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });

/** A clock the test moves by hand. */
export function clock(start = Date.parse("2026-12-03T12:00:00Z")) {
  let t = start;
  return { now: () => t, add: (ms: number) => void (t += ms), set: (iso: string) => void (t = Date.parse(iso)) };
}
