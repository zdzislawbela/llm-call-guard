// npm run demo: one day of a support inbox that labels tickets with Claude, played by a scripted fake model, so it
// runs anywhere, free, with no API key. Every guard shows up once: a bad answer retried, a refusal, an overload
// answered by the fallback model, a tenant over budget, and the account running out of credit.
import { createGuard, memoryTrace, MemoryStore, s } from "../src/index.ts";
import { apiError, fakeModel, json, noCredit, text } from "../test/fakeModel.ts";

const Ticket = s.object({ category: s.enum(["billing", "bug", "other"]), urgent: s.boolean() });
const usage = { input_tokens: 1500, output_tokens: 40 };
const model = fakeModel([
  json({ category: "bug", urgent: true }, usage, "req_01"),
  text("Sure! The category is billing.", "end_turn", usage), // not JSON: asked once more
  json({ category: "billing", urgent: false }, usage, "req_03"),
  text("", "refusal", usage), // declined: not asked again
  { throw: apiError(529, "529 overloaded_error") }, // Sonnet busy: once more on Haiku
  json({ category: "other", urgent: false }, usage, "req_05"),
  json({ category: "bug", urgent: false }, usage, "req_06"),
  { throw: noCredit() }, // the account is out of credit: the switch goes off
]);

const trace = memoryTrace();
const alerts: string[] = [];
const guard = createGuard({
  client: model.client,
  store: new MemoryStore(),
  trace: trace.sink,
  fallbackModel: "claude-haiku-4-5",
  budget: { monthlyUsd: (t) => (t === "small-shop" ? 0.012 : 5), onAlert: (a) => void alerts.push(`${a.tenant} at ${Math.round((100 * a.spentUsd) / a.limitUsd)}% of ${a.limitUsd} USD`) },
  onError: () => {},
});

const tickets: [string, string][] = [
  ["small-shop", "The app crashes when I upload a photo."],
  ["small-shop", "Why was I charged twice this month?"],
  ["big-corp", "<something the model won't touch>"],
  ["big-corp", "Can I change my username?"],
  ["small-shop", "Export to CSV is broken."],
  ["small-shop", "Hello?"],
  ["big-corp", "The dashboard is empty."],
  ["big-corp", "One more question."],
];

console.log("ticket results\n");
for (const [tenant, body] of tickets) {
  const a = await guard.ask({
    tenant,
    label: "ticket",
    request: { model: "claude-sonnet-5-5", max_tokens: 100, messages: [{ role: "user", content: body }] },
    answer: Ticket,
  });
  const what = a.ok ? `${a.value.category}${a.value.urgent ? ", urgent" : ""}` : `no answer: ${a.error}`;
  console.log(`${tenant.padEnd(11)} ${body.slice(0, 40).padEnd(41)} ${what.padEnd(28)} ${a.attempts} ${a.attempts === 1 ? "call " : "calls"} ${a.costUsd.toFixed(6)} USD`);
}

console.log("\ntrace (one line per model call)\n");
for (const e of trace.entries) {
  console.log([e.tenant.padEnd(11), e.model.padEnd(18), `try ${e.attempt}`, e.outcome.padEnd(10), (e.costUsd?.toFixed(6) ?? "").padEnd(9), e.requestId ?? "", e.detail ?? ""].join(" "));
}
console.log(`\nbudget alerts: ${alerts.join("; ") || "none"}`);
console.log(`kill switch: ${(await guard.killSwitch.reason("global")) ?? "on"}; ${model.requests.length} model requests for ${tickets.length} tickets`);
