import test from "node:test";
import assert from "node:assert/strict";
import { createBudget, createGuard, MemoryStore, monthOf, s, type BudgetAlert } from "../src/index.ts";
import { clock, fakeModel, json } from "./fakeModel.ts";

const request = { model: "claude-haiku-4-5", max_tokens: 100, messages: [] };
const answer = s.object({ ok: s.boolean() });
// 1000 input + 200 output on Haiku 4.5: 0.002 USD a call.
const reply = () => json({ ok: true });

test("past the month's limit a call is refused before it reaches the model, per tenant", async () => {
  const model = fakeModel(Array.from({ length: 10 }, reply));
  const guard = createGuard({ client: model.client, store: new MemoryStore(), budget: { monthlyUsd: 0.005 }, now: clock().now });
  const ask = (tenant: string) => guard.ask({ tenant, label: "x", request, answer });
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await ask("acme"));
  assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.error)), ["ok", "ok", "ok", "over_budget"], "0.006 spent ≥ 0.005");
  assert.equal(results[3].costUsd, 0);
  assert.equal((await ask("globex")).ok, true, "another tenant's month is its own");
  assert.equal(model.requests.length, 4);
});

test("a new month starts from zero, in the time zone the invoices use", async () => {
  const time = clock();
  time.set("2026-11-30T23:30:00Z");
  const guard = createGuard({ client: fakeModel([reply(), reply()]).client, store: new MemoryStore(), budget: { monthlyUsd: 0.002, timeZone: "Europe/Warsaw" }, now: time.now });
  const ask = () => guard.ask({ tenant: "acme", label: "x", request, answer });
  assert.equal((await ask()).ok, true);
  assert.equal(monthOf(time.now()), "2026-11");
  assert.equal(monthOf(time.now(), "Europe/Warsaw"), "2026-12", "00:30 in Warsaw is already December");
  const second = await ask();
  assert.equal(!second.ok && second.error, "over_budget");
  time.set("2026-12-31T23:30:00Z");
  assert.equal((await guard.budget.status("acme")).spentUsd, 0, "January in Warsaw");
});

test("the alert goes once per tenant and month, also with calls at the same time", async () => {
  const store = new MemoryStore();
  const time = clock();
  const alerts: BudgetAlert[] = [];
  const budget = createBudget(store, { monthlyUsd: 0.01, onAlert: (a) => void alerts.push(a) }, time.now);
  await Promise.all(Array.from({ length: 6 }, () => budget.record("acme", 0.002, 1200)));
  assert.equal(alerts.length, 1);
  assert.deepEqual({ ...alerts[0], spentUsd: undefined }, { tenant: "acme", month: "2026-12", spentUsd: undefined, limitUsd: 0.01 });
  assert.ok(alerts[0].spentUsd >= 0.008);
  time.set("2027-01-02T00:00:00Z");
  for (let i = 0; i < 4; i++) await budget.record("acme", 0.002, 1200);
  assert.equal(alerts.length, 2, "a new month, a new alert");
});

test("an alert that didn't go out is tried again on the next call", async () => {
  const store = new MemoryStore();
  let tries = 0;
  const budget = createBudget(store, { monthlyUsd: 0.001, onAlert: () => ++tries > 1 }, clock().now);
  await budget.record("acme", 0.002, 1);
  await budget.record("acme", 0.002, 1);
  await budget.record("acme", 0.002, 1);
  assert.equal(tries, 2);
});

test("limits per tenant; null means counted but never limited", async () => {
  const store = new MemoryStore();
  const budget = createBudget(store, { monthlyUsd: (t) => (t === "vip" ? null : 1) }, clock().now);
  await budget.record("vip", 50, 1);
  assert.deepEqual(await budget.status("vip"), { allowed: true, spentUsd: 50, limitUsd: Infinity, month: "2026-12" });
  await budget.record("small", 1, 1);
  assert.equal((await budget.status("small")).allowed, false);
});
