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

## How one call goes

```mermaid
flowchart TD
  ask["guard.ask()"] --> off{"kill switch off<br>for this key?"}
  off -- yes --> aiOff["ai_off<br>(no call made)"]
  off -- no --> budget{"tenant's month<br>spent?"}
  budget -- yes --> over["over_budget<br>(no call made)"]
  budget -- no --> call["model call<br>(schema sent as output format)"]
  call -- "503 / 529" --> fallback["once more on<br>fallbackModel"]
  call -- "no credit" --> noCredit["switch goes off for this key<br>no_credit"]
  call --> book["price the reply, add it to the<br>tenant's month, write a trace line"]
  fallback --> book
  book --> refused{"refusal?"}
  refused -- yes --> ref["refused<br>(not retried)"]
  refused -- no --> fits{"JSON that fits<br>the schema?"}
  fits -- yes --> ok["ok: typed value"]
  fits -- "no, first try,<br>time left" --> call
  fits -- "no, again" --> failed["ai_failed"]
```

Every arrow that ends a call returns an `Answer` with the cost and the number of tries so far. Only API errors
the guard has no answer for (a 400 from a bad request, a network error) are thrown.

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

### In the browser

Live at [llm-call-guard.vercel.app](https://llm-call-guard.vercel.app). The page in `demo/` runs the same library in
the browser against a scripted fake model, so it needs no key, sends nothing anywhere and costs nothing. Type a
support ticket, set the tenant's monthly budget, and ask. Three buttons make one thing go wrong on the next call:
**Bad JSON** (the guard asks once more), **Model overloaded** (a 529, answered by the fallback model) and
**No credit** (the kill switch goes off, later calls end at once with `ai_off`, and "Top up and probe" brings it
back). Each answer shows its cost per try, the budget meter shows what is left, and the trace fills one line per
model call.

![The browser demo after a retry, a fallback, a budget stop and a kill switch round trip](docs/demo.png)

```sh
npm run page   # builds and serves it on http://localhost:5174
```

The page is static: `vercel.json` runs `npm run page:build`, which compiles `src/` and copies it next to the page.
There are no server functions.

To see one real call, with a real request id and cost, use your own key. It asks the cheapest model once and
costs well under a cent:

```sh
cp .env.example .env   # fill in ANTHROPIC_API_KEY; .env is ignored by git
npm run live -- "The export button does nothing."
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

## Design decisions

- **No SDK wrapper, no runtime dependencies.** `ModelClient` describes only the one method the guard calls, so
  the official client plugs in as it is, a test passes a fake, and the library does not pin an SDK version.
- **A small schema builder instead of a validation library.** One definition gives three things that must agree:
  the TypeScript type, the JSON Schema sent as the structured output format, and the check of the reply. Objects
  are closed and every field is required, because that is the shape structured outputs accept.
- **Expected failures are values, surprises are exceptions.** `ai_off`, `over_budget`, `no_credit`, `refused`
  and `ai_failed` all need a planned screen, so they come back in `Answer`, and the type system makes the caller
  handle them. A bad request is a bug and is thrown.
- **Bookkeeping fails open.** A store or trace sink that throws is reported, and the call goes on. Losing one
  trace line is better than an AI feature that stops when the database hiccups.
- **The budget is a brake, not a meter.** It reads the month's spend before a call and adds the cost after it,
  with no lock. Calls already in flight can pass the limit by one call each, which keeps the store to two plain
  operations any database can do.
- **Prices are data you can replace.** The table carries the date it was checked, and a model missing from it
  costs `null` (reported), not 0.
- **TypeScript runs as it is.** Node 22.18 strips types, so tests and the demo run with no build step; `tsc` is
  only the type check and the npm build.

## How it was built

This is a cut-down copy of the AI call layer in a multi-tenant SaaS product, where each guard was added after
the problem it stops happened in production. The product keeps its own code; this repository holds no secrets,
client data or product code.

The code, the tests and this README were written by Claude Code agents, not typed by hand. They ran in
[Tuned Team](https://github.com/zdzislawbela/tunedteam), a director agent and specialist agents in tmux. The
owner set the scope and the rules: a copy, English, MIT, no secrets, tests on a fake model only, under 800 lines
of source. A specialist wrote the code on its own branch and stopped only when the type check, the 23 tests and
the demo passed. The owner reviews it before it is published, and decides what goes in.

## License

MIT
