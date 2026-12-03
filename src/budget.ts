/** A monthly AI budget per tenant, in USD. One tenant's runaway loop or heavy month must not spend everyone's
 * money, and you want to hear about it before the invoice, not from it. Calls past the limit are refused before
 * they reach the model; the first call past `alertShare` of the limit calls `onAlert`, once per tenant per month,
 * across all instances (the claim is in the store, not in memory). */

/** Where spend is counted, shared by every instance. */
export interface UsageStore {
  add(tenant: string, month: string, usd: number, tokens: number): Promise<void>;
  spent(tenant: string, month: string): Promise<{ usd: number; tokens: number }>;
  /** True for exactly one caller per tenant and month. */
  claimAlert(tenant: string, month: string): Promise<boolean>;
  /** Gives the claim back after an alert that failed to go out, so a later call tries again. */
  releaseAlert(tenant: string, month: string): Promise<void>;
}

export interface BudgetAlert {
  tenant: string;
  month: string;
  spentUsd: number;
  limitUsd: number;
}

export interface BudgetOptions {
  /** USD per month; a function for per tenant limits. null or Infinity: no limit (still counted). */
  monthlyUsd: number | null | ((tenant: string) => number | null);
  /** Share of the limit at which `onAlert` runs. Default 0.8. */
  alertShare?: number;
  /** Return false when the alert didn't go out: the claim is released and the next call tries again. */
  onAlert?: (alert: BudgetAlert) => Promise<boolean | void> | boolean | void;
  /** "Month" in this time zone ("Europe/Warsaw"); default UTC. Use the zone your invoices are in. */
  timeZone?: string;
}

/** "2026-12" for the given moment, in the time zone. */
export function monthOf(at: number, timeZone = "UTC"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).format(at).slice(0, 7);
}

export function createBudget(store: UsageStore, o: BudgetOptions, now: () => number = Date.now) {
  const share = o.alertShare ?? 0.8;
  const limitOf = (tenant: string): number => {
    const l = typeof o.monthlyUsd === "function" ? o.monthlyUsd(tenant) : o.monthlyUsd;
    return l ?? Infinity;
  };
  const month = () => monthOf(now(), o.timeZone);

  /** The tenant's month before a call. `allowed` is false once the limit is spent. */
  async function status(tenant: string) {
    const limitUsd = limitOf(tenant);
    const { usd } = await store.spent(tenant, month());
    return { allowed: usd < limitUsd, spentUsd: usd, limitUsd, month: month() };
  }

  /** After a call: counts it, then alerts when this call crossed the line. */
  async function record(tenant: string, usd: number, tokens: number): Promise<void> {
    const m = month();
    await store.add(tenant, m, usd, tokens);
    const limitUsd = limitOf(tenant);
    if (!o.onAlert || !Number.isFinite(limitUsd)) return;
    const { usd: spentUsd } = await store.spent(tenant, m);
    if (spentUsd < limitUsd * share || !(await store.claimAlert(tenant, m))) return;
    let sent: boolean | void = false;
    try {
      sent = await o.onAlert({ tenant, month: m, spentUsd, limitUsd });
    } finally {
      if (sent === false) await store.releaseAlert(tenant, m);
    }
  }

  return { status, record };
}

export type Budget = ReturnType<typeof createBudget>;
