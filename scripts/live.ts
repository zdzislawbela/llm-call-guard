// npm run live: one real call to the Claude API with every guard on, so you can see a real trace line, request id
// and cost. It needs your own key (copy .env.example to .env) and costs well under a cent. CI never runs it.
import Anthropic from "@anthropic-ai/sdk";
import { createGuard, jsonLineTrace, MemoryStore, s } from "../src/index.ts";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("No ANTHROPIC_API_KEY: copy .env.example to .env and fill it in. `npm run demo` needs no key.");
  process.exit(1);
}

const Ticket = s.object({
  category: s.enum(["billing", "bug", "other"]),
  urgent: s.boolean(),
  summary: s.string({ maxLength: 120 }),
});

const guard = createGuard({
  client: new Anthropic(),
  store: new MemoryStore(),
  budget: { monthlyUsd: 0.05 },
  fallbackModel: "claude-haiku-4-5",
  trace: jsonLineTrace,
});

const answer = await guard.ask({
  tenant: "me",
  label: "ticket",
  request: {
    model: process.env.MODEL || "claude-haiku-5-5",
    max_tokens: 300,
    system: "Label the support ticket.",
    messages: [{ role: "user", content: process.argv[2] ?? "I was charged twice this month, please refund one." }],
  },
  answer: Ticket,
  timeoutMs: 30_000,
});
console.log(answer);
