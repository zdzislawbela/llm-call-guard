import type { Usage } from "./types.ts";

/** One line per model call, also for the tries that failed: a retry costs money too, and "why was this answer
 * slow" is answered by the attempts, their stop reasons and Anthropic's request id. Send it wherever your logs go. */
export interface TraceEntry {
  at: string;
  label: string;
  tenant: string;
  /** The model that answered (the fallback model after an overload). */
  model: string;
  attempt: number;
  durationMs: number;
  outcome: "ok" | "bad_answer" | "refused" | "error";
  stopReason: string | null;
  requestId: string | null;
  usage: Usage | null;
  costUsd: number | null;
  /** Why the answer was turned down, or the error's message. */
  detail?: string;
}

export type TraceSink = (entry: TraceEntry) => void | Promise<void>;

/** Keeps the last `max` entries in memory: tests, the demo, a debug page. */
export function memoryTrace(max = 1000) {
  const entries: TraceEntry[] = [];
  const sink: TraceSink = (e) => {
    entries.push(e);
    if (entries.length > max) entries.shift();
  };
  return { sink, entries };
}

/** One JSON line per call on stdout, the shape most log collectors pick up as is. */
export const jsonLineTrace: TraceSink = (e) => {
  console.log(JSON.stringify({ msg: "llm_call", ...e }));
};
