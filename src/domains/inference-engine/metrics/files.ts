import type { MetricDefinition, MetricFile, MetricStatus } from "../../../core/contracts/metrics.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { definition, metricFile } from "../../../plugins/metrics/files.js";

export type MeasurementSeries = { path: string; status: Record<string, string>; points: JsonValue[] };

function row(value: JsonValue | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Keep tool-supplied counts, including zero. A missing count cannot be inferred from a rate. */
function requestDefinitions(points: JsonValue[]): MetricDefinition[] {
  const entries = new Map<string, MetricDefinition>();
  for (const point of points) {
    const values = row(row(row(point).performance).values);
    for (const [id, item] of Object.entries(row(values.statistics))) {
      const { unit, count, p50 } = row(item);
      if (typeof unit !== "string" || !unit) continue;
      const direction = /throughput|interactivity/iu.test(id) ? "higher" : /ttft|ttfo|tpot|itl|latency|errors/iu.test(id) ? "lower" : undefined;
      const key = JSON.stringify([id, unit]);
      const previous = entries.get(key);
      const samples = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && previous?.samples !== null
        ? (previous?.samples ?? 0) + count : null;
      entries.set(key, definition(id, unit, p50 == null ? "per-measurement" : "distribution",
        "reported-request-samples", samples, direction));
    }
  }
  if (entries.size) return [...entries.values()];
  return [
    definition("latency", "ms", "percentiles", "requests-per-measurement", null, "lower"),
    definition("throughput", "requests/s", "rate", "requests-per-measurement", null, "higher"),
    definition("token-throughput", "token/s", "rate", "tokens-per-measurement", null, "higher"),
  ];
}

const timings: Record<string, string[]> = {
  "execution/operators": ["operatorDeviceUs", "operatorHostUs", "kernelDurationUs", "kernelWaitUs"],
  "parallelism/communication": ["communicationUs", "exposedCommunicationUs"],
  "parallelism/timeline": ["computeUs", "communicationUs", "overlapUs", "exposedCommunicationUs"],
};

export function serviceMetricFiles(series: MeasurementSeries[]): MetricFile[] {
  return series.map(({ path, status, points }) => {
    const states = Object.values(status);
    const count = states.filter(state => ["measured", "complete", "completed", "partial", "host-only"].includes(state)).length;
    const state: MetricStatus = states.length && states.every(value => value === "disabled") ? "disabled"
      : !count ? "unavailable" : count < states.length || states.some(s => s === "partial" || s === "host-only") ? "partial" : "complete";
    const [category, group] = path.split("/");
    if (!category || !group || path !== category + "/" + group) throw new TypeError("Invalid measurement group");
    // Request counts and device sample sizes belong to individual measurements.
    const definitions = path === "service/requests" ? requestDefinitions(points)
      : [definition(group, "point", "coverage", "measurement-points", count)];
    for (const id of timings[path] ?? []) definitions.push(definition(id, "us", "per-rank", "trace-ranks", null, "lower"));
    if (path === "resource/npu") definitions.push(definition("allocatorMB", "MB", "per-rank", "trace-ranks", null));
    if (path === "recommendation/performance") {
      const lengths = points.map(p => row(row(row(p).performance).values).successfulRequests);
      const total = lengths.every(n => typeof n === "number") ? lengths.reduce((sum, n) => sum + n, 0) : null;
      definitions.push(definition("e2eMs", "ms", "distribution", "successful-requests", total, "lower"));
    }
    return metricFile(category, group, points.length ? { status, points } : null, state, ...definitions);
  });
}
