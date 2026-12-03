import test from "node:test";
import assert from "node:assert/strict";
import { createGuard, createKillSwitch, isCreditError, MemoryStore, s } from "../src/index.ts";
import { apiError, clock, fakeModel, json, noCredit } from "./fakeModel.ts";

const request = { model: "claude-haiku-4-5", max_tokens: 100, messages: [] };
const answer = s.object({ ok: s.boolean() });

test("'no money' is told apart from 'slow down'", () => {
  assert.equal(isCreditError(noCredit()), true);
  assert.equal(isCreditError(apiError(400, "400 You have reached your specified workspace API usage limits")), true);
  assert.equal(isCreditError(apiError(429, "429", { error: { type: "enforced_spend_limit_reached" } })), true);
  assert.equal(isCreditError(apiError(429, "429 rate_limit_error")), false, "a rate limit passes");
  assert.equal(isCreditError(apiError(400, "400 max_tokens too large")), false);
  assert.equal(isCreditError(new Error("fetch failed")), false, "no status: no answer at all");
});

test("the first 'no money' turns the AI off: later calls stop before the model, on every instance", async () => {
  const store = new MemoryStore();
  const time = clock();
  const model = fakeModel([{ throw: noCredit() }, json({ ok: true })]);
  const one = createGuard({ client: model.client, store, now: time.now, onError: () => {} });
  const a = await one.ask({ tenant: "acme", label: "x", request, answer });
  assert.equal(!a.ok && a.error, "no_credit");
  const b = await one.ask({ tenant: "globex", label: "x", request, answer });
  assert.equal(!b.ok && b.error, "ai_off");
  assert.equal(model.requests.length, 1);
  const other = createGuard({ client: model.client, store, now: time.now });
  assert.equal(await other.killSwitch.isOff("global"), true, "a second instance reads the store");
  assert.equal((await store.get("global"))?.reason, "credit");
});

test("'no money' on a tenant's own key stops only that tenant; a manual global switch stops everyone", async () => {
  const store = new MemoryStore();
  const model = fakeModel([{ throw: noCredit() }, json({ ok: true })]);
  const guard = createGuard({ client: model.client, store, now: clock().now, onError: () => {} });
  const own = await guard.ask({ tenant: "acme", label: "x", request, answer, keyScope: "acme" });
  assert.equal(!own.ok && own.error, "no_credit");
  assert.equal((await guard.ask({ tenant: "acme", label: "x", request, answer, keyScope: "acme" })).ok, false);
  assert.equal((await guard.ask({ tenant: "globex", label: "x", request, answer })).ok, true, "our key still pays");
  await guard.killSwitch.turnOff("global");
  const after = await guard.ask({ tenant: "initech", label: "x", request, answer, keyScope: "initech" });
  assert.equal(!after.ok && after.error, "ai_off");
});

test("an instance trusts what it read for 30 s; a store that can't say keeps the last answer", async () => {
  const store = new MemoryStore();
  const time = clock();
  const ks = createKillSwitch(store, { now: time.now, onError: () => {} });
  assert.equal(await ks.isOff("global"), false);
  await store.setIfAbsent("global", { reason: "manual", since: "x", probeAt: null });
  assert.equal(await ks.isOff("global"), false, "cached");
  time.add(30_000);
  assert.equal(await ks.isOff("global"), true);
  store.get = async () => { throw new Error("db down"); };
  time.add(30_000);
  assert.equal(await ks.isOff("global"), true, "last known, not 'on' and not a throw");
});

test("the way back: a probe at most every 10 min clears a credit switch; a manual one stays", async () => {
  const store = new MemoryStore();
  const time = clock();
  const ks = createKillSwitch(store, { now: time.now });
  await ks.turnOff("global", "credit");
  let probes = 0;
  const broke = async () => { probes++; throw noCredit(); };
  assert.equal(await ks.probeBack("global", broke), false, "just went off: too soon");
  time.add(10 * 60_000);
  assert.equal(await ks.probeBack("global", broke), false);
  assert.equal(await ks.probeBack("global", broke), false, "probed a moment ago");
  assert.equal(probes, 1);
  time.add(10 * 60_000);
  assert.equal(await ks.probeBack("global", async () => { throw new Error("fetch failed"); }), false, "no answer proves nothing");
  time.add(10 * 60_000);
  assert.equal(await ks.probeBack("global", async () => { throw apiError(400, "400 bad request"); }), true, "an answer about the call: it pays again");
  assert.equal(await ks.isOff("global"), false);

  await ks.turnOff("global", "manual");
  time.add(60 * 60_000);
  assert.equal(await ks.probeBack("global", async () => "ok"), false);
  assert.equal(await ks.isOff("global"), true);
});
