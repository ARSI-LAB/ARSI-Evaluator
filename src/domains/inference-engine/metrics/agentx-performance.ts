import { definition, metricFile } from "../../../plugins/metrics/files.js";
import { serviceMetricFiles } from "./files.js";
import { inferenceResult } from "../result.js";
import type { MeasurementStep, Measurement } from "../workload.js";
import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { parseAgentXSummary, successfulAgentXWindow } from "../benchmarks/agentx/evidence/summary.js";
import { selectedRecords } from "../../../plugins/metrics/records.js";
import { attemptStatus, isEvaluationComplete } from "../../../core/results/evaluation-outcome.js";
import { resultDirectory } from "../../../core/artifacts/artifacts.js";
import { agentXMeasurementFiles } from "./agentx-measurement-files.js";

export class AgentXPerformanceMetrics implements Metrics {
  readonly series = agentXMeasurementFiles;
  readonly name = "agentx-performance";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    if (!snapshot.run.requestedMetrics?.length) {
      return { value, files: [metricFile("service", "requests", value,
        snapshot.records.length ? "complete" : "unavailable",
        definition("requests", "source-defined", "per-measurement", "measurements", snapshot.records.length))] };
    }
    return { value, files: serviceMetricFiles(this.series(snapshot, value)) };
  }

  async calculate(snapshot: ResultSnapshot): Promise<JsonValue> {
    const records = selectedRecords(snapshot);
    if (snapshot.run.protocol.resultSchema !== "inference.measurement") return { applicable: false, points: [] };
    const source = snapshot.run.source;
    if (!source) return { applicable: true, taskSetKnown: false, points: [] };
    const byTask = new Map(records.map(record => [record.key.unitId, record]));
    const read = (solve: Measurement | null | undefined) => {
      const summary = solve ? parseAgentXSummary(solve.observations) : null;
      if (summary && (summary.workload.revision !== source.revision ||
        source.files.find(file => file.path === "traces.jsonl")?.sha256 !== summary.workload.sha256))
        throw new TypeError("AgentX summary differs from the run source lock");
      return summary;
    };
    const stepMeasurement = (step: MeasurementStep | undefined) =>
      step?.verdict && !step.errors.length ? read(step.measurement) : null;
    const selected = new Set(snapshot.run.units.map(unit => unit.id));
    const artifact = (id: string, tail: string) => {
      const record = byTask.get(id);
      return record ? `${resultDirectory(snapshot.run, record.key)}/${tail}` : null;
    };
    const points = [...new Set(snapshot.run.units.map(unit => unit.id).map(id => id.replace(/-profiling$/u, "")))].map(unitId => {
      const formal = byTask.get(unitId);
      const saved = inferenceResult(formal);
      const steps = saved?.steps;
      const performanceStep = steps?.find(step => step.name === "performance");
      const profileStep = steps?.find(step => step.name === "profiling");
      const summary = steps ? stepMeasurement(performanceStep) : formal && isEvaluationComplete(formal) ? read(saved?.measurement) : null;
      const point = { unitId, status: formal ? attemptStatus(formal) : "pending", measurement: summary };
      const diagnosticId = steps ? unitId : unitId + "-profiling";
      const hasProfile = !!steps || selected.has(diagnosticId);
      if (!hasProfile && !summary?.workload.collection) return point;
      const batch = summary?.measuredConcurrency ?? summary?.workload.concurrency ?? Number(/-c(\d+)$/u.exec(unitId)?.[1]);
      if (steps && summary && (summary.workload.collection?.type !== "performance" || !unitId.endsWith("-c" + batch)))
        throw new TypeError("AgentX formal result differs from its concurrency point");
      const record = byTask.get(diagnosticId);
      const diagnostic = steps ? stepMeasurement(profileStep) : record && isEvaluationComplete(record) ? read(inferenceResult(record)?.measurement) : null;
      if (diagnostic && (diagnostic.workload.collection?.type !== "profiling" || diagnostic.workload.concurrency !== batch))
        throw new TypeError("AgentX diagnostic result differs from its concurrency point");
      const skipped = steps && !profileStep;
      const error = profileStep?.errors[0]?.message ?? record?.errors[0]?.message ??
        (skipped ? "Profiling skipped: formal measurement did not complete successfully" : undefined);
      const missingStatus = !record ? "pending" : skipped || error?.includes("Profiling skipped:") ? "skipped" :
        record.executionStatus === "cancelled" ? "cancelled" : "failed";
      const profiling = hasProfile ? { ...(diagnostic?.deviceProfile ?? { status: missingStatus, ...(error ? { error } : {}) }),
        artifactDirectory: diagnostic?.deviceProfile ? artifact(diagnosticId, diagnostic.artifactDirectory ?? "profiling/outputs") : null,
        traceCount: diagnostic?.workload.traceCount ?? null, requests: diagnostic?.replayCoverage?.successfulRequests ?? null } : undefined;
      const diagnosticStatus = diagnostic?.deviceProfile?.coverageStatus ?? diagnostic?.deviceProfile?.status;
      if (!selected.has(unitId)) return { unitId, measurement: null, status: diagnosticStatus ?? missingStatus,
        collections: [{ concurrency: batch, dataset: diagnostic?.workload.dataset ?? null, ...(profiling ? { profiling } : {}) }] };
      const performanceStatus = summary ? successfulAgentXWindow(summary) ?
        "measured" : "partial" : point.status;
      const complete = performanceStatus === "measured" && (!summary?.engine || summary.engine.status === "measured") &&
        (!profiling || diagnosticStatus === "measured");
      return { ...point, status: !summary ? point.status : complete ? "measured" : "partial", collections: [{
        dataset: summary?.workload.dataset ?? null, concurrency: batch, performanceStatus,
        performanceDirectory: summary ? artifact(unitId, summary.artifactDirectory ?? "performance/outputs") : null, ...(summary?.engine ? { engine: summary.engine } : {}),
        ...(profiling ? { profiling } : {}) }] };
    });
    return { applicable: true, points };
  }
}
