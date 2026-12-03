/** A kill switch per scope ("global", or one tenant that brings its own API key). It goes off by itself on the
 * first "no money" answer from Anthropic, because every later call would fail the same way, and each failure costs
 * a user a wait. It comes back by itself: a tiny probe call, at most once per `probeEveryMs` across all instances,
 * clears a switch that went off for credit. A switch turned off by hand ("manual") stays off until you turn it on. */

export type OffReason = "credit" | "manual";

export interface OffState {
  reason: OffReason;
  since: string;
  /** The last probe for the way back; null before the first. */
  probeAt: string | null;
}

/** Where the switches live, shared by every instance (a table row, a Redis key). `get` throws when it can't say. */
export interface FlagStore {
  get(scope: string): Promise<OffState | null>;
  /** Writes only when no state is there: a manual switch must not turn into a credit one the probe clears. */
  setIfAbsent(scope: string, state: OffState): Promise<void>;
  setProbe(scope: string, at: string): Promise<void>;
  clear(scope: string): Promise<void>;
}

export interface KillSwitchOptions {
  /** How long an instance trusts what it read. The switch is read before every call, so it must be cheap. */
  cacheMs?: number;
  probeEveryMs?: number;
  now?: () => number;
  onError?: (where: string, error: unknown) => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Anthropic said "no money", not "slow down": the credit balance is used up (400 "credit balance is too low"),
 * the console's usage limit is reached (400 "... specified ... usage limits"), or the spend limit is enforced
 * (429 enforced_spend_limit_reached). A plain 429 rate limit is not one: retrying that later works. */
export function isCreditError(error: unknown): boolean {
  if (!isRecord(error) || typeof error.status !== "number") return false;
  let body = "";
  try {
    body = JSON.stringify(error.error ?? null);
  } catch {
    body = "";
  }
  const text = `${typeof error.message === "string" ? error.message : ""} ${body}`;
  if (error.status === 400) return /credit balance|specified [^"]*usage limits?/i.test(text);
  if (error.status === 429) return /enforced_spend_limit_reached/.test(text);
  return false;
}

export function createKillSwitch(store: FlagStore, o: KillSwitchOptions = {}) {
  const cacheMs = o.cacheMs ?? 30_000;
  const probeEveryMs = o.probeEveryMs ?? 10 * 60_000;
  const now = o.now ?? Date.now;
  const onError = o.onError ?? ((where, error) => console.error(`llm-call-guard: ${where}`, error));
  const cache = new Map<string, { reason: OffReason | null; at: number }>();

  /** Why the scope is off now, null when on. A store that can't say keeps the last answer, or "on": a database
   * hiccup must not take the AI away from everyone. */
  async function reason(scope: string): Promise<OffReason | null> {
    const last = cache.get(scope);
    if (last && now() - last.at < cacheMs) return last.reason;
    let r: OffReason | null;
    try {
      r = (await store.get(scope))?.reason ?? null;
    } catch (error) {
      onError(`kill switch read ${scope}`, error);
      r = last?.reason ?? null;
    }
    cache.set(scope, { reason: r, at: now() });
    return r;
  }

  /** Off at once on this instance, and in the store for the others. Never throws. */
  async function turnOff(scope: string, why: OffReason = "manual"): Promise<void> {
    const at = new Date(now()).toISOString();
    cache.set(scope, { reason: why, at: now() });
    try {
      await store.setIfAbsent(scope, { reason: why, since: at, probeAt: why === "credit" ? at : null });
    } catch (error) {
      onError(`kill switch write ${scope}`, error);
    }
  }

  async function turnOn(scope: string): Promise<void> {
    await store.clear(scope);
    cache.set(scope, { reason: null, at: now() });
  }

  /** A credit switch whose last probe is old enough: try `probe` (a tiny call). Any answer but "no money", even an
   * error about the call itself, means the account pays again. No answer at all (network, timeout) proves nothing.
   * True when the scope is back on. Never throws. */
  async function probeBack(scope: string, probe: () => Promise<unknown>): Promise<boolean> {
    try {
      const state = await store.get(scope);
      if (state?.reason !== "credit") return false;
      if (state.probeAt && now() - Date.parse(state.probeAt) < probeEveryMs) return false;
      await store.setProbe(scope, new Date(now()).toISOString());
      try {
        await probe();
      } catch (error) {
        if (isCreditError(error) || !isRecord(error) || typeof error.status !== "number") return false;
      }
      await turnOn(scope);
      return true;
    } catch (error) {
      onError(`kill switch probe ${scope}`, error);
      return false;
    }
  }

  return { reason, isOff: async (scope: string) => (await reason(scope)) !== null, turnOff, turnOn, probeBack };
}

export type KillSwitch = ReturnType<typeof createKillSwitch>;
