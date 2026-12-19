import { createHash } from "node:crypto";
import type { Row } from "./trace-store.js";

export type ToolStats = { name: string; calls: number; completed: number; failures: number; repeated: number;
  recovered: number; timed: number; durationMs: number; maxMs: number };

export const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const list = (value: unknown): Row[] => Array.isArray(value) ? value.map(object) : [];

function empty(name: string): ToolStats {
  return { name, calls: 0, completed: 0, failures: 0, repeated: 0, recovered: 0, timed: 0, durationMs: 0, maxMs: 0 };
}

/** Reduce ATIF once at ingest. Arguments and output never enter the metrics index. */
export function toolStats(steps: unknown): ToolStats[] {
  const groups = new Map<string, ToolStats>();
  const failed = new Set<string>();
  const seen = new Set<string>();
  for (const step of list(steps)) {
    if (!Array.isArray(step.tool_calls)) continue;
    const results = new Map(list(object(step.observation).results).map(result => [result.source_call_id, object(result.extra)]));
    for (const call of list(step.tool_calls)) {
      const name = String(call.function_name ?? "unknown").slice(0, 128);
      const item = groups.get(name) ?? empty(name);
      groups.set(name, item);
      item.calls++;
      const fingerprint = createHash("sha256").update(JSON.stringify([name, call.arguments])).digest("base64");
      if (seen.has(fingerprint)) item.repeated++;
      seen.add(fingerprint);
      const result = results.get(call.tool_call_id);
      if (!result) continue;
      item.completed++;
      if (result.isError === true || result.is_error === true || ["error", "failed", "cancelled"].includes(String(result.status))) {
        item.failures++;
        failed.add(name);
      } else if (failed.delete(name)) item.recovered++;
      if (result.timing_source !== "runtime") continue;
      const start = Date.parse(String(result.started_at)), end = Date.parse(String(result.ended_at));
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        item.timed++;
        item.durationMs += end - start;
        item.maxMs = Math.max(item.maxMs, end - start);
      }
    }
  }
  return [...groups.values()];
}

export function combineTools(sessions: Row[]): ToolStats[] {
  const totals = new Map<string, ToolStats>();
  for (const session of sessions) for (const tool of list(object(session.stats).tools)) {
    const name = String(tool.name);
    const group = totals.get(name) ?? empty(name);
    totals.set(name, group);
    for (const field of ["calls", "completed", "failures", "repeated", "recovered", "timed", "durationMs"] as const)
      group[field] += Number(tool[field] ?? 0);
    group.maxMs = Math.max(group.maxMs, Number(tool.maxMs ?? 0));
  }
  return [...totals.values()].sort((a, b) => b.durationMs - a.durationMs || b.calls - a.calls);
}
