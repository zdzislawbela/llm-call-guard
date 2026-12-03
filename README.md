# llm-call-guard

Put one guard in front of every Claude call in a product. You get back a **typed JSON answer checked against a
schema**, with one retry when it doesn't fit. Each call's **cost in USD** is counted against a **monthly budget per
tenant**. A **kill switch** trips on the first "no credit" error and comes back by itself. Every try gets a
**trace line**.

It has no runtime dependencies and needs no SDK adapter: the official `@anthropic-ai/sdk` client plugs in as it is.
Storage sits behind two small interfaces, with an in-memory store included.

```ts
import Anthropic from "@anthropic-ai/sdk";
import { createGuard, jsonLineTrace, MemoryStore, s } from "llm-call-guard";

const Ticket = s.object({
  category: s.enum(["billing", "bug", "other"]),
  urgent: s.boolean(),
  summary: s.string({ maxLength: 120 }),
});

const guard = createGuard({
  client: new Anthropic(),
  store: new MemoryStore(), // your database behind the same interfaces with more than one instance
  budget: { monthlyUsd: 20, onAlert: (a) => notifyOps(`${a.tenant} spent ${a.spentUsd} of ${a.limitUsd} USD`) },
  fallbackModel: "claude-haiku-4-5",
  trace: jsonLineTrace,
});

const answer = await guard.ask({
  tenant: "acme",
  label: "ticket",
  request: { model: "claude-sonnet-5-5", max_tokens: 300, messages: [{ role: "user", content: ticketText }] },
  answer: Ticket, // also sent as the structured output format
});
if (answer.ok) route(answer.value.category); // typed: "billing" | "bug" | "other"
else showFallback(answer.error); // "ai_off" | "over_budget" | "no_credit" | "refused" | "ai_failed"
```

## Why each guard exists

These come from running AI features in a multi-tenant product where each of these went wrong at least once.

- **Schema check with one retry.** Structured outputs make a wrong shape rare, not impossible. A reply can still
  be cut off at `max_tokens`, or wrapped in "Sure! Here is the JSON". It can also fit the types but break a rule
  the schema can't express (`s.refine`). One more try usually fixes it. Two bad answers in a row point to the
  prompt, so the caller gets `ai_failed` and shows its own clear message instead of saving junk. The second try
  only gets the time the first one left over, so a route's own deadline still holds.
- **Refusals are not retried.** The same prompt refuses again, so a retry costs money and an extra wait for
  nothing.
- **Cost per call, also for failed tries.** A retried answer costs twice as much. You only see that if every try
  is priced: input, output, cache reads and writes, and web searches. A model missing from the price table counts
  as unknown, never as free.
- **Monthly budget per tenant.** One tenant's loop or busy month must not spend everyone's money. Calls past the
  limit stop before they reach the model. `onAlert` runs once per tenant per month, when spending passes a share of
  the limit (80% by default). It stays once per month across instances because the claim lives in the store. If
  the alert fails to go out, the claim is released and the next call tries again.
- **Kill switch that trips on "no credit".** When the account runs out of credit, every later call fails the same
  way, and each one makes a user wait first. The first credit error turns the switch off for every instance.
  Calls then fail at once with `ai_off`. A rate limit (429) does not trip it, because waiting fixes that.
  The switch comes back by itself: at most every 10 minutes, a tiny probe call clears a switch that went off for
  credit. A switch turned off by hand stays off.
  A tenant that brings its own API key gets its own scope (`keyScope`), so their empty account stops only them.
- **Overload fallback.** On 503 or 529, the call is made once more on a lighter model. A plainer answer is
  better than an error page. It happens only once, so a real outage still reaches you.
- **A trace line per try.** Each line has the model that answered, the attempt number, the duration, the stop
  reason, Anthropic's request id, the usage and the cost. That answers "why was this slow" and "why did this
  cost so much" after the fact. The first thing Anthropic support asks for is the request id.
- **Bookkeeping never changes an answer.** A trace sink or store that throws is reported through `onError` and
  the call goes on. If the store can't be read, the AI stays on: a database hiccup must not switch it off.

## Demo

```sh
npm run demo
```

This replays one day of a support inbox against a scripted fake model. It needs no API key and costs nothing.
Every guard shows up at least once:

```
ticket results

small-shop  The app crashes when I upload a photo.    bug, urgent                  1 call  0.003400 USD
small-shop  Why was I charged twice this month?       billing                      2 calls 0.006800 USD
big-corp    <something the model won't touch>         no answer: refused           1 call  0.003400 USD
big-corp    Can I change my username?                 other                        1 call  0.001700 USD
small-shop  Export to CSV is broken.                  bug                          1 call  0.003400 USD
small-shop  Hello?                                    no answer: over_budget       0 calls 0.000000 USD
big-corp    The dashboard is empty.                   no answer: no_credit         1 call  0.000000 USD
big-corp    One more question.                        no answer: ai_off            0 calls 0.000000 USD

trace (one line per model call)

small-shop  claude-sonnet-5-5  try 1 ok         0.003400  req_01
small-shop  claude-sonnet-5-5  try 1 bad_answer 0.003400   not JSON
small-shop  claude-sonnet-5-5  try 2 ok         0.003400  req_03
big-corp    claude-sonnet-5-5  try 1 refused    0.003400   refused
big-corp    claude-haiku-4-5   try 1 ok         0.001700  req_05
small-shop  claude-sonnet-5-5  try 1 ok         0.003400  req_06
big-corp    claude-sonnet-5-5  try 1 error                 400 credit balance is too low

budget alerts: small-shop at 85% of 0.012 USD
kill switch: credit; 8 model requests for 8 tickets
```

## API

- `createGuard(options)` returns `{ ask, killSwitch, budget }`.
  - `ask({ tenant, label, request, answer, timeoutMs?, keyScope? })` returns `Answer<T>`, either
    `{ ok: true, value, costUsd, attempts }` or `{ ok: false, error, costUsd, attempts }`. API errors other than
    the ones above are thrown to you unchanged, after they are traced.
  - `answer` is either a `Schema` built with `s` or a parse function `(json) => T | null`. A schema is also sent
    as `output_config.format` unless the request sets its own format.
- `s.object / string / number / boolean / enum / array / nullable / refine` builds one definition that gives the
  TypeScript type (`Infer<typeof X>`), the JSON Schema (`X.json`) and the check (`X.check(value)`, which returns
  the reason and the path, such as `tags[2]: expected string`).
- `costOf(model, usage, prices?)` gives the USD cost of one reply. `DEFAULT_PRICES` was checked against
  Anthropic's pricing page on 2026-11-22; pass your own table, because prices change.
- `createKillSwitch(store)` returns `isOff`, `reason`, `turnOff`, `turnOn` and `probeBack`. `isCreditError(e)`
  tells you whether an error means "no money".
- `createBudget(store, { monthlyUsd, alertShare?, onAlert?, timeZone? })` returns `status` and `record`.
  `monthlyUsd` can be a function of the tenant, and `null` means counted but not limited.
- `UsageStore` and `FlagStore` are the storage interfaces. `MemoryStore` implements both. With several instances,
  back them with your database: a usage table summed per month, a unique row per alert claim, and one flag row
  per scope.
- `memoryTrace()` and `jsonLineTrace` are two ready trace sinks.

The budget is a brake, not an exact meter: calls already in flight can each push past the limit by one call.

## Development

Requires Node.js 22.18 or newer, which runs the TypeScript directly.

```sh
npm install
npm run typecheck   # also checks that the official SDK client fits ModelClient (test/sdk-compat.ts)
npm test            # node --test, every test on a scripted fake model (test/fakeModel.ts)
npm run demo
```

Neither the tests nor CI ever call the paid API, and there is no API key anywhere in the repository.

## License

MIT
