import type { MetricFile, MetricStatus } from "../../../core/contracts/metrics.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { definition, metricFile } from "../../../plugins/metrics/files.js";

export type MeasurementSeries = { path: string; status: Record<string, string>; points: JsonValue[] };

export function serviceMetricFiles(series: MeasurementSeries[]): MetricFile[] {
  return series.map(({ path, status, points }) => {
    const states = Object.values(status);
    const count = states.filter(state => ["measured", "complete", "completed", "partial", "host-only"].includes(state)).length;
    const state: MetricStatus = states.length && states.every(value => value === "disabled") ? "disabled"
      : !count ? "unavailable" : count < states.length || states.some(s => s === "partial" || s === "host-only") ? "partial" : "complete";
    const [category, group] = path.split("/");
    if (!category || !group || path !== category + "/" + group) throw new TypeError("Invalid measurement group");
    // Request counts and device sample sizes belong to individual measurements.
    const definitions = path === "service/requests" ? [
      definition("latency", "ms", "percentiles", "requests-per-measurement", null, "lower"),
      definition("throughput", "requests/s", "rate", "requests-per-measurement", null, "higher"),
      definition("token-throughput", "token/s", "rate", "tokens-per-measurement", null, "higher"),
    ] : [definition(group, "source-defined", "per-measurement", "measurement-points", count)];
    return metricFile(category, group, points.length ? { status, points } : null, state, ...definitions);
  });
}
