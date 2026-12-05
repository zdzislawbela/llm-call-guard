# llm-call-guard

**A safety layer for apps that call Claude on behalf of their customers.**

When your product calls Claude directly, sooner or later one of these happens:

- the model returns broken or cut-off JSON, and your app crashes or saves junk;
- you don't know what each feature or customer costs until the invoice arrives;
- one customer's runaway loop spends everyone's money;
- your API credit runs out, and every user waits seconds for an error;
- Anthropic is overloaded, and users get an error page;
- something was slow or expensive, and you have no record of why.

`llm-call-guard` handles all six. You call `guard.ask(...)` instead of `client.messages.create(...)` and get back
either a typed, validated answer or a named reason why there is none, so you can show the right message. No runtime
dependencies, about 6.5 kB gzipped.

[Live demo](https://llm-call-guard.vercel.app) · [Quick start](#quick-start) · [How a call goes](#how-one-call-goes) · [API](#api)

![The browser demo after a retry, a fallback, a budget stop and a kill switch round trip](docs/demo.png)

## What you get

| Guard | What it does |
| --- | --- |
| 🧾 **Typed answers** | The reply is checked against your schema. If it doesn't fit, the guard asks once more. |
| 💵 **Cost per call** | Every try is priced in USD, including failed ones and retries. |
| 📊 **Monthly budget per tenant** | Calls past a tenant's limit stop before they reach the model. An alert fires at 80%. |
| 🔌 **Kill switch** | Trips on the first "no credit" error, so users don't wait for calls that will fail. Comes back by itself. |
| 🪂 **Overload fallback** | On 503 / 529 the call is made once more on a lighter model. |
| 🔍 **Trace line per try** | Model, attempt, duration, stop reason, request id, usage and cost. |

The official `@anthropic-ai/sdk` client plugs in as it is — no adapter. Storage sits behind two small interfaces;
an in-memory store is included.

## Quick start

```sh
npm install github:zdzislawbela/llm-call-guard @anthropic-ai/sdk
```

```ts
import Anthropic from "@anthropic-ai/sdk";
import { createGuard, jsonLineTrace, MemoryStore, s } from "llm-call-guard";

// 1. Describe the answer you want
const Ticket = s.object({
  category: s.enum(["billing", "bug", "other"]),
  urgent: s.boolean(),
  summary: s.string({ maxLength: 120 }),
});

// 2. Create the guard once
const guard = createGuard({
  client: new Anthropic(),
  store: new MemoryStore(), // use your database when you run more than one instance
  budget: { monthlyUsd: 20, onAlert: (a) => notifyOps(`${a.tenant} spent ${a.spentUsd} of ${a.limitUsd} USD`) },
  fallbackModel: "claude-haiku-4-5",
  trace: jsonLineTrace,
});

// 3. Ask through it
const answer = await guard.ask({
  tenant: "acme",
  label: "ticket",
  request: { model: "claude-sonnet-5-5", max_tokens: 300, messages: [{ role: "user", content: ticketText }] },
  answer: Ticket, // also sent as the structured output format
});

if (answer.ok) route(answer.value.category); // typed: "billing" | "bug" | "other"
else showFallback(answer.error);
```

### What can come back

`guard.ask()` never throws for expected problems. It returns an `Answer` — check `ok` and show the right screen:

| Result | Meaning | Model called? |
| --- | --- | --- |
| `ok: true` | `value` is typed and fits the schema | yes |
| `ai_off` | The kill switch is off for this key | no |
| `over_budget` | The tenant used up this month's budget | no |
| `no_credit` | The account ran out of credit; the kill switch just turned off | yes |
| `refused` | The model refused (not retried — it would refuse again) | yes |
| `ai_failed` | Two answers in a row didn't fit the schema | yes, twice |

Every `Answer` also carries `costUsd` and `attempts`. Only errors the guard has no answer for — a 400 from a bad
request, a network error — are thrown.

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

## Why each guard exists

Each of these went wrong at least once while running AI features in a multi-tenant product.

<details>
<summary><b>Schema check with one retry</b> — structured outputs make a wrong shape rare, not impossible</summary>

A reply can be cut off at `max_tokens`, wrapped in "Sure! Here is the JSON", or fit the types but break a rule the
schema can't express (`s.refine`). One more try usually fixes it. Two bad answers in a row point to the prompt, so
the caller gets `ai_failed` instead of saving junk. The second try only gets the time the first one left over, so
the route's deadline still holds.
</details>

<details>
<summary><b>Refusals are not retried</b> — the same prompt refuses again</summary>

A retry would only cost money and make the user wait longer.
</details>

<details>
<summary><b>Cost per call, also for failed tries</b> — a retried answer costs twice</summary>

You only see that if every try is priced: input, output, cache reads and writes, and web searches. A model missing
from the price table is traced with cost `null` and reported through `onError` on every call. It adds 0 to the
budget, so keep the table current when you switch models.
</details>

<details>
<summary><b>Monthly budget per tenant</b> — one tenant's loop must not spend everyone's money</summary>

Calls past the limit stop before they reach the model. `onAlert` runs once per tenant per month when spending
passes a share of the limit (80% by default). The claim lives in the store, so it stays once per month across
instances. If the alert fails to go out, the claim is released and the next call tries again.
</details>

<details>
<summary><b>Kill switch on "no credit"</b> — otherwise every call fails the same way, slowly</summary>

The first credit error turns the switch off for every instance; later calls fail at once with `ai_off`.

- A rate limit (429) does **not** trip it — waiting fixes that.
- It comes back by itself. While it is off for credit, a call through `guard.ask()` sends a 1-token probe at most
  every 10 minutes (across instances). When the account pays again, the probe clears the switch and that same
  call goes through.
- A switch turned off by hand stays off.
- A tenant with its own API key gets its own scope (`keyScope`), so their empty account stops only them.
</details>

<details>
<summary><b>Overload fallback</b> — a plainer answer beats an error page</summary>

On 503 or 529 the call is made once more on a lighter model. Only once, so a real outage still reaches you.
</details>

<details>
<summary><b>A trace line per try</b> — answers "why was this slow / so expensive?"</summary>

Each line has the model, attempt number, duration, stop reason, Anthropic's request id, usage and cost. The request
id is the first thing Anthropic support asks for.
</details>

<details>
<summary><b>Bookkeeping never changes an answer</b> — a database hiccup must not switch AI off</summary>

A trace sink or store that throws is reported through `onError` and the call goes on. If the store can't be read,
the AI stays on.
</details>

## Try it

| How | Command | Needs a key? |
| --- | --- | --- |
| Terminal demo — one day of a support inbox | `npm run demo` | no |
| Browser demo — [live](https://llm-call-guard.vercel.app) or local on :5174 | `npm run page` | no |
| One real call to the cheapest model (well under a cent) | `npm run live -- "The export button does nothing."` | yes |

For the real call, copy `.env.example` to `.env` and fill in `ANTHROPIC_API_KEY` (`.env` is ignored by git).

**Browser demo:** type a support ticket, set the tenant's budget, and ask. Three buttons break the next call on
purpose — **Bad JSON** (the guard retries), **Model overloaded** (fallback model answers) and **No credit** (kill
switch goes off; "Top up and ask again" lets the guard probe its own way back). The page is static and sends nothing anywhere.

<details>
<summary>Terminal demo output</summary>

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
</details>

## API

| Export | What it is |
| --- | --- |
| `createGuard(options)` | Returns `{ ask, killSwitch, budget }`. |
| `ask({ tenant, label, request, answer, timeoutMs?, keyScope? })` | Returns `Answer<T>`: `{ ok: true, value, costUsd, attempts }` or `{ ok: false, error, costUsd, attempts }`. Other API errors are traced, then thrown unchanged. |
| `s.object / string / number / boolean / enum / array / nullable / refine` | One definition gives the TypeScript type (`Infer<typeof X>`), the JSON Schema (`X.json`) and the check (`X.check(value)`, which reports the path, e.g. `tags[2]: expected string`). |
| `costOf(model, usage, prices?)` | USD cost of one reply. |
| `DEFAULT_PRICES` | Price table checked on 2026-11-22. Pass your own — prices change. |
| `createKillSwitch(store)` | `isOff`, `reason`, `turnOff`, `turnOn`, `probeBack`. |
| `isCreditError(e)` | Whether an error means "no money". |
| `createBudget(store, { monthlyUsd, alertShare?, onAlert?, timeZone? })` | `status` and `record`. `monthlyUsd` can be a function of the tenant; `null` means counted, not limited. |
| `UsageStore`, `FlagStore` | The storage interfaces. `MemoryStore` implements both. |
| `memoryTrace()`, `jsonLineTrace` | Two ready trace sinks. |

**`answer`** in `ask()` is either a schema built with `s` or a parse function `(json) => T | null`. A schema is also
sent as `output_config.format`, unless the request sets its own format.

**Several instances?** Back the stores with your database: a usage table summed per month, a unique row per alert
claim, and one flag row per scope.

> The budget is a brake, not an exact meter: calls already in flight can each push past the limit by one call.

## Development

Requires Node.js 22.18+, which runs TypeScript directly.

```sh
npm install
npm run typecheck   # also checks the official SDK client fits ModelClient (test/sdk-compat.ts)
npm test            # node --test, all on a scripted fake model (test/fakeModel.ts)
npm run demo
```

Neither the tests nor CI ever call the paid API, and there is no API key in the repository.

## Design decisions

- **No SDK wrapper, no runtime dependencies.** `ModelClient` describes only the one method the guard calls, so the
  official client plugs in as it is, a test passes a fake, and no SDK version is pinned.
- **A small schema builder instead of a validation library.** The TypeScript type, the JSON Schema and the reply
  check must agree, so one definition gives all three. Objects are closed and every field is required — the shape
  structured outputs accept.
- **Expected failures are values, surprises are exceptions.** Every `error` in `Answer` needs a planned screen, so
  the type system makes the caller handle it. A bad request is a bug and is thrown.
- **Bookkeeping fails open.** Losing one trace line is better than an AI feature that stops when the database
  hiccups.
- **The budget is a brake, not a meter.** It reads the month's spend before a call and adds the cost after, with no
  lock. That keeps the store to two plain operations any database can do.
- **Prices are data you can replace.** The table carries the date it was checked; an unknown model is
  traced as `null` and reported, so a missing price is loud, not silent.
- **TypeScript runs as it is.** Node 22.18 strips types, so tests and the demo need no build step; `tsc` is only
  the type check and the npm build. The browser page is static: `vercel.json` runs `npm run page:build`, which
  compiles `src/` next to the page.

## How it was built

I built this with Claude Code agents running in [Tuned Team](https://github.com/zdzislawbela/tunedteam), my
setup of a director agent and specialist agents in tmux. I set the scope and the rules: English, MIT, no runtime
dependencies, no secrets, tests on a fake model only, under 800 lines of source. A specialist wrote the code on its
own branch and stopped only when the type check, the full test suite and the demo passed. I review every change
before it is published and decide what goes in.

## License

MIT
