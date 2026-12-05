import { createBudget, type BudgetOptions, type UsageStore } from "./budget.ts";
import { costOf, DEFAULT_PRICES, tokensOf, type PriceTable } from "./cost.ts";
import { createKillSwitch, isCreditError, type FlagStore, type KillSwitchOptions } from "./killSwitch.ts";
import type { Schema } from "./schema.ts";
import type { TraceEntry, TraceSink } from "./trace.ts";
import type { ModelClient, ModelReply, ModelRequest } from "./types.ts";

export type GuardError =
  /** The kill switch is off: no call was made. */
  | "ai_off"
  /** The tenant's month is spent: no call was made. */
  | "over_budget"
  /** Anthropic said "no money"; the switch went off for every later call. */
  | "no_credit"
  /** The model declined; asking the same prompt again would decline again, so it isn't. */
  | "refused"
  /** Two answers that didn't fit the schema (or one, and no time left for a second). */
  | "ai_failed";

export type Answer<T> =
  | { ok: true; value: T; costUsd: number; attempts: number }
  | { ok: false; error: GuardError; costUsd: number; attempts: number };

export interface GuardOptions {
  client: ModelClient;
  /** Spend and switches. MemoryStore for one process; your database behind the same interfaces for many. */
  store: UsageStore & FlagStore;
  /** Without it spend is still counted (and traced), never limited. */
  budget?: BudgetOptions;
  prices?: PriceTable;
  trace?: TraceSink;
  /** Asked once more on this model when the first answers 503 or 529 (overloaded): a plainer answer beats none. */
  fallbackModel?: string;
  killSwitch?: KillSwitchOptions;
  /** A second try starts only with at least this much of `timeoutMs` left. Default 5 s. */
  minRetryMs?: number;
  now?: () => number;
  onError?: (where: string, error: unknown) => void;
}

export interface AskInput<T> {
  /** Whose money and whose budget. */
  tenant: string;
  /** What the call is for, in the trace ("summary", "triage"). */
  label: string;
  request: ModelRequest;
  /** A Schema (also sent as the output format unless the request has its own), or a parse function: return null
   * or throw for an answer you won't use. */
  answer: Schema<T> | ((json: unknown) => T | null);
  /** For both tries together, so a route's own deadline still holds. Default 60 s. */
  timeoutMs?: number;
  /** The kill switch scope of the API key this call uses: "global" for yours, the tenant's id for a key they
   * brought. "No money" on their key stops only them. A manual "global" switch stops every scope. */
  keyScope?: string;
}

const TRIES = 2;
const OVERLOADED = new Set([503, 529]);
const statusOf = (e: unknown) => (e && typeof e === "object" ? (e as { status?: unknown }).status : undefined);

/** The reply's JSON, or a reason there is none: cut at max_tokens, no text, not JSON. */
function jsonOf(reply: ModelReply): { json: unknown } | { why: string } {
  if (reply.stop_reason !== "end_turn" && reply.stop_reason !== "stop_sequence") return { why: `stopped: ${reply.stop_reason}` };
  const text = reply.content.find((b) => b.type === "text")?.text;
  if (text === undefined) return { why: "no text block" };
  try {
    return { json: JSON.parse(text) };
  } catch {
    return { why: "not JSON" };
  }
}

export function createGuard(o: GuardOptions) {
  const now = o.now ?? Date.now;
  const onError = o.onError ?? ((where, error) => console.error(`llm-call-guard: ${where}`, error));
  const prices = o.prices ?? DEFAULT_PRICES;
  const minRetryMs = o.minRetryMs ?? 5_000;
  const killSwitch = createKillSwitch(o.store, { now, onError, ...o.killSwitch });
  const budget = createBudget(o.store, o.budget ?? { monthlyUsd: null }, now);

  // Bookkeeping must never change an answer: a failed trace or usage write is reported and the call goes on.
  const safely = async (where: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (error) {
      onError(where, error);
    }
  };

  async function isOff(scope: string): Promise<boolean> {
    if (await killSwitch.isOff(scope)) return true;
    return scope !== "global" && (await killSwitch.reason("global")) === "manual";
  }

  /** A switch that went off for credit: at most once per `cacheMs` per instance, let the kill switch try its probe
   * (which itself runs at most once per `probeEveryMs` across instances). True when the scope is back on. */
  const probeTried = new Map<string, number>();
  const probeGapMs = o.killSwitch?.cacheMs ?? 30_000;
  async function probedBack(scope: string, model: string): Promise<boolean> {
    if ((await killSwitch.reason(scope)) !== "credit") return false;
    const last = probeTried.get(scope);
    if (last !== undefined && now() - last < probeGapMs) return false;
    probeTried.set(scope, now());
    const probe = async () => o.client.messages.create({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }, { timeout: 10_000 });
    return (await killSwitch.probeBack(scope, probe)) && !(await isOff(scope));
  }

  /** One request; on 503/529 once more on the fallback model, within the same deadline. Returns the reply and the
   * model that gave it. */
  async function send(request: ModelRequest, deadline: number): Promise<{ reply: ModelReply; model: string }> {
    try {
      return { reply: (await o.client.messages.create(request, { timeout: deadline - now() })) as ModelReply, model: request.model };
    } catch (error) {
      const fallback = o.fallbackModel;
      if (!fallback || fallback === request.model || !OVERLOADED.has(statusOf(error) as number)) throw error;
      const left = deadline - now();
      if (left < minRetryMs) throw error;
      onError(`${request.model} answered ${String(statusOf(error))}, once more on ${fallback}`, error);
      return { reply: (await o.client.messages.create({ ...request, model: fallback }, { timeout: left })) as ModelReply, model: fallback };
    }
  }

  async function ask<T>(input: AskInput<T>): Promise<Answer<T>> {
    const { tenant, label } = input;
    const scope = input.keyScope ?? "global";
    const timeoutMs = input.timeoutMs ?? 60_000;
    let costUsd = 0;
    let attempts = 0;
    const done = (a: { ok: true; value: T } | { ok: false; error: GuardError }): Answer<T> => ({ ...a, costUsd: Math.round(costUsd * 1e6) / 1e6, attempts });

    if ((await isOff(scope)) && !(await probedBack(scope, input.request.model))) return done({ ok: false, error: "ai_off" });
    // A store that can't say lets the call through: a hiccup must not stop the AI. Calls already in flight can
    // pass the limit by one call each; the limit is a brake, not an exact meter.
    let allowed = true;
    await safely("budget read", async () => void (allowed = (await budget.status(tenant)).allowed));
    if (!allowed) return done({ ok: false, error: "over_budget" });

    const check = typeof input.answer === "function" ? input.answer : null;
    const schema = typeof input.answer === "function" ? null : input.answer;
    const request: ModelRequest = schema && !("output_config" in input.request)
      ? { ...input.request, output_config: { format: { type: "json_schema", schema: schema.json } } }
      : input.request;

    const start = now();
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const left = timeoutMs - (now() - start);
      if (attempt > 1 && left < minRetryMs) break;
      attempts = attempt;
      const began = now();
      const entry = (e: Partial<TraceEntry>): TraceEntry => ({
        at: new Date(began).toISOString(), label, tenant, model: request.model, attempt, durationMs: now() - began,
        outcome: "ok", stopReason: null, requestId: null, usage: null, costUsd: null, ...e,
      });

      let sent: { reply: ModelReply; model: string };
      try {
        sent = await send(request, now() + left);
      } catch (error) {
        await safely("trace", () => o.trace?.(entry({ outcome: "error", detail: error instanceof Error ? error.message : String(error) })));
        if (!isCreditError(error)) throw error;
        await killSwitch.turnOff(scope, "credit");
        return done({ ok: false, error: "no_credit" });
      }

      const { reply, model } = sent;
      const cost = costOf(model, reply.usage, prices);
      if (cost === null) onError(`no price for ${model}: its calls count as 0 USD`, null);
      costUsd += cost ?? 0;
      await safely("budget write", () => budget.record(tenant, cost ?? 0, tokensOf(reply.usage)));

      let value: T | null = null;
      let why: string | undefined;
      if (reply.stop_reason === "refusal") why = "refused";
      else {
        const read = jsonOf(reply);
        if ("why" in read) why = read.why;
        else if (schema) why = schema.check(read.json) ?? undefined;
        if (!why) {
          try {
            value = check ? check("json" in read ? read.json : null) : ("json" in read ? (read.json as T) : null);
            if (value === null) why = "turned down by the parse function";
          } catch (error) {
            why = `parse function threw: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
      }
      const outcome = why === "refused" ? "refused" : why ? "bad_answer" : "ok";
      await safely("trace", () => o.trace?.(entry({ model, outcome, stopReason: reply.stop_reason, requestId: reply._request_id ?? null, usage: reply.usage, costUsd: cost, detail: why })));
      if (outcome === "refused") return done({ ok: false, error: "refused" });
      if (outcome === "ok") return done({ ok: true, value: value as T });
    }
    return done({ ok: false, error: "ai_failed" });
  }

  return { ask, killSwitch, budget };
}

export type Guard = ReturnType<typeof createGuard>;
