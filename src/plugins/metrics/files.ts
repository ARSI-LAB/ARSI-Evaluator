import type { MetricDefinition, MetricFile, MetricStatus } from "../../core/contracts/metrics.js";
import type { JsonValue } from "../../core/contracts/task.js";

export function coverage(included: number, total: number): MetricStatus {
  return !included ? "unavailable" : included < total ? "partial" : "complete";
}

export function definition(id: string, unit: string, aggregation: string, population: string,
  samples: number | null, direction?: "higher" | "lower"): MetricDefinition {
  return { id, unit, aggregation, population, samples, version: 1, ...(direction && { direction }) };
}

export function metricFile(category: string, group: string, data: JsonValue, status: MetricStatus,
  ...definitions: MetricDefinition[]): MetricFile {
  return { category, group, version: 1, status, definitions, data, scope: "selected-results" };
}
