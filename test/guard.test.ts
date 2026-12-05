import test from "node:test";
import assert from "node:assert/strict";
import { createGuard, memoryTrace, MemoryStore, s, type GuardOptions } from "../src/index.ts";
import { apiError, clock, fakeModel, json, noCredit, text, type Step } from "./fakeModel.ts";

const Reply = s.object({ sentiment: s.enum(["positive", "negative"]), score: s.number({ min: 0, max: 1 }) });
const request = { model: "claude-haiku-4-5", max_tokens: 200, messages: [{ role: "user", content: "Rate: great service!" }] };
const GOOD = { sentiment: "positive", score: 0.9 };

function setup(steps: Step[], more: Partial<GuardOptions> = {}) {
  const model = fakeModel(steps);
  const store = new MemoryStore();
  const trace = memoryTrace();
  const time = clock();
  const errors: string[] = [];
  const guard = createGuard({ client: model.client, store, trace: trace.sink, now: time.now, onError: (w) => void errors.push(w), ...more });
  const ask = (o: object = {}) => guard.ask({ tenant: "acme", label: "sentiment", request, answer: Reply, ...o });
  return { guard, ask, model, store, trace: trace.entries, time, errors };
}

test("a good answer: typed value, cost, one trace line, and the schema sent as the output format", async () => {
  const t = setup([json(GOOD)]);
  const a = await t.ask();
  assert.deepEqual(a, { ok: true, value: GOOD, costUsd: 0.002, attempts: 1 });
  assert.deepEqual(t.model.requests[0].body.output_config, { format: { type: "json_schema", schema: Reply.json } });
  assert.equal(t.model.requests[0].timeout, 60_000);
  assert.deepEqual(t.trace.map((e) => [e.outcome, e.attempt, e.costUsd, e.requestId]), [["ok", 1, 0.002, "req_1"]]);
  assert.deepEqual(await t.store.spent("acme", "2026-12"), { usd: 0.002, tokens: 1200 });
});

test("a bad answer is asked once more; both tries are paid for and traced", async () => {
  for (const bad of [json({ sentiment: "meh", score: 0.5 }), text("Sure! Here is the JSON:"), text('{"sentiment":', "max_tokens")]) {
    const t = setup([bad, json(GOOD)]);
    const a = await t.ask();
    assert.equal(a.ok, true);
    assert.equal(a.attempts, 2);
    assert.equal(a.costUsd, 0.004);
    assert.deepEqual(t.trace.map((e) => e.outcome), ["bad_answer", "ok"]);
  }
  const t = setup([json({ sentiment: "meh", score: 0.5 }), json({ score: 2 })]);
  const a = await t.ask();
  assert.deepEqual([a.ok, !a.ok && a.error, a.attempts], [false, "ai_failed", 2]);
  assert.deepEqual(t.trace.map((e) => e.detail), ["sentiment: expected one of positive, negative", "sentiment: expected one of positive, negative"]);
});

test("a refusal is not asked again: the same prompt would refuse again", async () => {
  const t = setup([text("", "refusal"), json(GOOD)]);
  const a = await t.ask();
  assert.deepEqual([a.ok, !a.ok && a.error, a.attempts], [false, "refused", 1]);
  assert.equal(t.model.left(), 1);
});

test("the second try gets what is left of the timeout, and none when under 5 s is left", async () => {
  const time = clock();
  const t = setup([() => (time.add(20_000), json({ bad: true })), json(GOOD)], { now: time.now });
  assert.equal((await t.ask({ timeoutMs: 30_000 })).ok, true);
  assert.deepEqual(t.model.requests.map((r) => r.timeout), [30_000, 10_000]);
  const u = setup([() => (time.add(26_000), json({ bad: true })), json(GOOD)], { now: time.now });
  const a = await u.ask({ timeoutMs: 30_000 });
  assert.deepEqual([!a.ok && a.error, a.attempts, u.model.left()], ["ai_failed", 1, 1]);
});

test("a parse function instead of a schema: null or a throw is a bad answer; no output format is added", async () => {
  const parse = (j: unknown) => {
    const n = (j as { n?: unknown }).n;
    if (n === "boom") throw new Error("boom");
    return typeof n === "number" ? n : null;
  };
  const t = setup([json({ n: "x" }), json({ n: "boom" })]);
  const a = await t.ask({ answer: parse });
  assert.equal(a.ok, false);
  assert.deepEqual(t.trace.map((e) => e.detail), ["turned down by the parse function", "parse function threw: boom"]);
  assert.equal(t.model.requests[0].body.output_config, undefined);
  const u = setup([json({ n: 7 })]);
  assert.deepEqual(await u.ask({ answer: parse }), { ok: true, value: 7, costUsd: 0.002, attempts: 1 });
});

test("an API error is traced and thrown to the caller as it was", async () => {
  const t = setup([{ throw: apiError(500, "server error") }]);
  await assert.rejects(t.ask(), /server error/);
  assert.deepEqual(t.trace.map((e) => [e.outcome, e.detail]), [["error", "server error"]]);
  assert.equal(await t.guard.killSwitch.isOff("global"), false, "a 500 is not about money");
});

test("overloaded (529): once more on the fallback model, priced as that model", async () => {
  const t = setup([{ throw: apiError(529, "overloaded") }, json(GOOD)], { fallbackModel: "claude-haiku-5-5" });
  const a = await t.ask();
  assert.equal(a.ok, true);
  assert.equal(a.costUsd, 0.0002, "Haiku 5.5: 1000 * 0.1 + 200 * 0.5 micro-dollars");
  assert.deepEqual(t.model.requests.map((r) => r.body.model), ["claude-haiku-4-5", "claude-haiku-5-5"]);
  assert.equal(t.trace[0].model, "claude-haiku-5-5");
  const u = setup([{ throw: apiError(529, "overloaded") }]);
  await assert.rejects(u.ask(), /overloaded/, "no fallback set: the error as it was");
});

test("bookkeeping never changes an answer: a failing trace or store is reported, the value still comes back", async () => {
  const t = setup([json(GOOD)], { trace: () => { throw new Error("log down"); } });
  t.store.add = async () => { throw new Error("db down"); };
  t.store.spent = async () => { throw new Error("db down"); };
  assert.equal((await t.ask()).ok, true);
  assert.deepEqual(t.errors, ["budget read", "budget write", "trace"]);
});

test("after no credit the guard probes its own way back, at most once per 10 min, then answers again", async () => {
  const t = setup([{ throw: noCredit() }, { throw: noCredit() }, json({ pong: true }), json(GOOD)]);
  const err = async () => { const a = await t.ask(); return a.ok ? "ok" : a.error; };
  assert.equal(await err(), "no_credit");
  assert.equal(await err(), "ai_off");
  assert.equal(t.model.requests.length, 1, "no call and no probe right after it went off");

  t.time.add(10 * 60_000);
  assert.equal(await err(), "ai_off", "still broke: the probe got no credit");
  assert.equal(await err(), "ai_off");
  assert.equal(t.model.requests.length, 2, "one probe, not one per call");
  assert.deepEqual([t.model.requests[1].body.max_tokens, t.model.requests[1].body.output_config], [1, undefined]);

  t.time.add(10 * 60_000);
  const a = await t.ask();
  assert.deepEqual([a.ok, a.attempts], [true, 1], "topped up: the probe clears the switch and the call goes through");
  assert.equal(await t.guard.killSwitch.isOff("global"), false);
});

test("a manual switch is never probed back", async () => {
  const t = setup([json(GOOD)]);
  await t.guard.killSwitch.turnOff("global", "manual");
  t.time.add(60 * 60_000);
  const a = await t.ask();
  assert.deepEqual([a.ok, !a.ok && a.error, t.model.requests.length], [false, "ai_off", 0]);
});

test("the fallback gets only what is left of the timeout, and is skipped when too little is left", async () => {
  const time = clock();
  const overloadedAfter = (ms: number) => () => { time.add(ms); throw apiError(529, "overloaded"); };
  const t = setup([overloadedAfter(20_000), json(GOOD)], { now: time.now, fallbackModel: "claude-haiku-5-5" });
  assert.equal((await t.ask({ timeoutMs: 30_000 })).ok, true);
  assert.deepEqual(t.model.requests.map((r) => r.timeout), [30_000, 10_000]);
  const u = setup([overloadedAfter(26_000), json(GOOD)], { now: time.now, fallbackModel: "claude-haiku-5-5" });
  await assert.rejects(u.ask({ timeoutMs: 30_000 }), /overloaded/, "under 5 s left: the overload as it was");
  assert.equal(u.model.left(), 1);
});
