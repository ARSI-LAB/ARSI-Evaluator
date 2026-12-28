import { distribution } from "./model-metrics.js";
import { object } from "./tool-metrics.js";
import type { Row } from "./trace-store.js";

const value = (n: unknown) => {
  const number = typeof n === "string" && n.trim() ? Number(n) : n;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 ? number : null;
};

/** Retain native measurement conventions. Non-streamed wall times cannot enter TTFT. */
export function inferenceMetrics(payload: unknown): Row[] {
  const result = object(payload);
  const step = Array.isArray(result.steps) ? result.steps.find(item => object(item).name === "performance") : result;
  const metrics = object(object(object(step).measurement).observations);
  if (metrics.kind === "aisbench" && metrics.phase !== "profiling") {
    const groups = Array.isArray(metrics.groups) ? metrics.groups.map(object) : [{ statistics: metrics.rows, ...object(metrics.workload) }];
    return groups.map((group: Row) => {
      const last = object(Array.isArray(group.statistics) ? group.statistics.at(-1) : undefined);
      const totals = object(group.totals);
      return { kind: "aisbench", concurrency: value(group.concurrency), measured: group.status === undefined || group.status === "measured",
        requests: value(totals.total_req ?? last.total_req), errors: value(totals.failed_req ?? last.failed_req),
        ttftP90: value(last["TTFT P90"]), tpotP90: value(last["TPOT SLO_P90"]), e2eP90: value(last["E2EL P90"]),
        throughput: value(last.qps), inputRate: value(last.input_token_throughput),
        outputRate: value(last.output_throughput), totalRate: value(last.E2E_throughput) };
    });
  }
  if (metrics.version === 2 && Array.isArray(metrics.samples)) {
    const records = metrics.samples.map(object);
    const formal = records.filter(row => row.phase === "measure");
    const successes = formal.filter(row => row.status === "ok" && row.choiceCount === 1);
    const latencies = distribution(successes.map(row => value(row.e2eMs)));
    const seconds = value(metrics.wallSeconds);
    return [{ kind: "recommendation", warmup: records.filter(row => row.phase === "warmup").length, requests: formal.length,
      errors: formal.length - successes.length, e2e: latencies, measured: latencies.n > 0,
      throughput: seconds ? formal.length / seconds : null }];
  }
  return [];
}
