import { meterKey, meterValue } from "../../core/results/meters.js";
import { metricFile, definition } from "./files.js";
import type { Metrics, MetricResults, PublishedMetric } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { assertJsonValue } from "../../core/validation/input.js";

export async function aggregateMetrics(snapshot: ResultSnapshot, plugins: Metrics[], files: PublishedMetric[] = []): Promise<MetricResults> {
  if (!snapshot.run.source) return { initialization: { taskSet: "undetermined", selected: null, valid: null, coverage: null,
    error: snapshot.run.failure?.code ?? null } };
  const names = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.name.trim() || names.has(plugin.name))
      throw new Error(`Invalid or duplicate metric name: ${plugin.name}`);
    names.add(plugin.name);
  }
  const metrics: MetricResults = Object.create(null) as MetricResults;
  for (const plugin of plugins) {
    const output = await plugin.compute(structuredClone(snapshot));
    if (!output || !Array.isArray(output.files) || !Object.hasOwn(output, "value"))
      throw new TypeError("Metrics plugin must return { value, files }: " + plugin.name);
    const { value } = output;
    for (const file of output.files) {
      assertJsonValue(file, "metric file");
      files.push({ ...file, provider: plugin.name });
    }
    assertJsonValue(value, `metrics.${plugin.name}`);
    metrics[plugin.name] = value;
  }
  if (snapshot.attemptHistory) {
    const attempts = snapshot.attemptHistory;
    const records = attempts.flatMap(attempt => attempt.record ? [attempt.record] : []);
    const partialAttempts = records.filter(record => record.accounting?.complete === false).length;
    const usage: Record<string, JsonValue> = {};
    for (const field of ["inputTokens", "outputTokens", "totalTokens"] as const) {
      const known = records.map(record => meterValue(record.accounting, field)).filter((value): value is number => typeof value === "number");
      usage[field] = {
        total: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
        covered: known.length,
        attempts: attempts.length,
        partialAttempts,
      };
    }
    const preparationDurationMs = snapshot.run.preparationRounds?.reduce((sum, round) =>
      sum + (round.finishedAt === null ? 0 : Date.parse(round.finishedAt) - Date.parse(round.startedAt)), 0) ?? null;
    const knownTotal = records.some(record => meterValue(record.accounting, "cost", "USD") !== null && meterValue(record.accounting, "cost", "USD") !== undefined)
      ? records.reduce((sum, record) => sum + (meterValue(record.accounting, "cost", "USD") ?? 0), 0) : null;
    const unknownAttempts = attempts.length - records.filter(record => record.accounting?.complete && meterValue(record.accounting, "cost", "USD") != null).length;
    const totals = new Map<string, { id: string; unit: string; source: string; stage?: string; total: number | null; covered: number; complete: number }>();
    for (const record of records) for (const meter of record.accounting?.observations ?? []) {
      const key = meterKey(meter);
      const current = totals.get(key) ?? { id: meter.id, unit: meter.unit, source: meter.source,
        ...(meter.stage && { stage: meter.stage }), total: null, covered: 0, complete: 0 };
      if (meter.value !== null) {
        current.total = (current.total ?? 0) + meter.value;
        current.covered++;
        if (meter.complete && record.accounting?.complete) current.complete++;
      }
      totals.set(key, current);
    }
    metrics["attempt-accounting"] = {
      meters: [...totals.values()],
      attempts: attempts.length,
      preparationDurationMs,
      durationMs: records.reduce((sum, record) => sum + record.durationMs, 0),
      usage,
      cost: { knownTotal, unknownAttempts, currency: "USD" },
    };
    files.push({ ...metricFile("execution", "accounting", metrics["attempt-accounting"],
      !attempts.length ? "unavailable" : records.length < attempts.length || partialAttempts ? "partial" : "complete",
      definition("duration", "ms", "sum", "committed-attempts", records.length),
      ...(["inputTokens", "outputTokens", "totalTokens"] as const).map(id => definition(id, "token", "sum", "attempts-with-known-usage",
        records.filter(record => typeof meterValue(record.accounting, id) === "number").length)),
      definition("cost", "USD", "sum", "known-cost-attempts", attempts.length - unknownAttempts)),
      version: 2, scope: "all-attempts", provider: "attempt-accounting" });
  }
  return metrics;
}
