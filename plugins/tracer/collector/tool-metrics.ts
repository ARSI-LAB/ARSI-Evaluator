import { analyzeHarnessTools, emptyToolStats as empty, type ToolStats } from "arsi-evaluator";
import type { Row } from "./trace-store.js";

export type { ToolStats };
export const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const list = (value: unknown): Row[] => Array.isArray(value) ? value.map(object) : [];

/** Share the exact same matching and timing rules with read-only Evaluator queries. */
export function toolStats(steps: unknown): ToolStats[] {
  return analyzeHarnessTools(steps).tools;
}

export function combineTools(sessions: Row[]): ToolStats[] {
  const totals = new Map<string, ToolStats>();
  for (const session of sessions) for (const tool of list(object(session.stats).tools)) {
    const name = String(tool.name);
    const group = totals.get(name) ?? empty(name);
    totals.set(name, group);
    for (const field of ["calls", "completed", "failures", "repeated", "recovered", "missing", "unknown", "timed", "durationMs"] as const)
      group[field] += Number(tool[field] ?? 0);
    group.maxMs = Math.max(group.maxMs, Number(tool.maxMs ?? 0));
  }
  return [...totals.values()].sort((a, b) => b.durationMs - a.durationMs || b.calls - a.calls);
}
