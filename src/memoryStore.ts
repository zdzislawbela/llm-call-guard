import type { UsageStore } from "./budget.ts";
import type { FlagStore, OffState } from "./killSwitch.ts";

/** Both stores in one process's memory: tests, scripts, a single server. With more than one instance, back the
 * same two interfaces with your database (a usage table summed per month, a flags table), so every instance sees
 * the same spend and the same switch. */
export class MemoryStore implements UsageStore, FlagStore {
  readonly usage = new Map<string, { usd: number; tokens: number }>();
  readonly alerts = new Set<string>();
  readonly flags = new Map<string, OffState>();

  async add(tenant: string, month: string, usd: number, tokens: number): Promise<void> {
    const key = `${tenant}|${month}`;
    const was = this.usage.get(key) ?? { usd: 0, tokens: 0 };
    // Micro-dollar steps, as costOf gives them: no float drift over thousands of calls.
    this.usage.set(key, { usd: Math.round((was.usd + usd) * 1e6) / 1e6, tokens: was.tokens + tokens });
  }

  async spent(tenant: string, month: string) {
    return { ...(this.usage.get(`${tenant}|${month}`) ?? { usd: 0, tokens: 0 }) };
  }

  async claimAlert(tenant: string, month: string): Promise<boolean> {
    const key = `${tenant}|${month}`;
    if (this.alerts.has(key)) return false;
    this.alerts.add(key);
    return true;
  }

  async releaseAlert(tenant: string, month: string): Promise<void> {
    this.alerts.delete(`${tenant}|${month}`);
  }

  async get(scope: string): Promise<OffState | null> {
    const s = this.flags.get(scope);
    return s ? { ...s } : null;
  }

  async setIfAbsent(scope: string, state: OffState): Promise<void> {
    if (!this.flags.has(scope)) this.flags.set(scope, { ...state });
  }

  async setProbe(scope: string, at: string): Promise<void> {
    const s = this.flags.get(scope);
    if (s) s.probeAt = at;
  }

  async clear(scope: string): Promise<void> {
    this.flags.delete(scope);
  }
}
