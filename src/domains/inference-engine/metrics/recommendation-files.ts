import { findUnit } from "../../../core/results/layout.js";
import { resultDirectory } from "../../../core/artifacts/artifacts.js";
import type { MeasurementMetricFile } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";

import { savedPhase } from "../benchmarks/recommendation/evidence.js";
import { serviceDiagnosticSection } from "./agentx-measurement-files.js";

function row(value: JsonValue | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function recommendationFiles(snapshot: ResultSnapshot, value: JsonValue, phase: "performance" | "profiling"): MeasurementMetricFile[] {
  const layout = snapshot.run, metric = row(value);
  if (!layout.requestedMetrics || !Array.isArray(metric.points) || metric.applicable !== true) return [];
  const formal = ["service/requests", "engine/engine", "recommendation/performance"];
  if (!layout.requestedMetrics.includes("recommendation/profiling")) formal.push("resource/npu");
  const records = new Map(snapshot.records.map(record => [record.key.unitId, record]));
  const files: MeasurementMetricFile[] = layout.requestedMetrics.filter(path => formal.includes(path) === (phase === "performance"))
    .map(path => ({ path, points: [], status: {} }));
  for (const item of metric.points) {
    const p = row(item);
    const label = findUnit(layout, String(p.unitId))!.directory;
    const record = records.get(String(p.unitId));
    const directory = record ? resultDirectory(snapshot.run, record.key) : "";
    const source = directory + "/" + phase;
    for (const file of files) {
      let values: JsonValue;
      let status = p.valid ? "measured" : "unavailable";
      if (file.path === "resource/npu") {
        const target = savedPhase(records.get(String(p.unitId)), "performance").evidence?.npuTelemetry;
        const samples = Array.isArray(target) ? target : [];
        const perf = samples.length ? { source: directory + "/performance", values: { devices: samples },
          status: samples.every(s => row(s).status === "measured") ? "measured" :
            samples.some(s => ["measured", "partial"].includes(String(row(s).status))) ? "partial" : "unavailable" } : null;
        const diagnostic = phase === "profiling" ? serviceDiagnosticSection(file.path, row(p.profile), source) : null;
        const states = [perf?.status, diagnostic?.status].filter(Boolean);
        status = states.length && states.every(s => s === "measured") ? "measured" :
          states.some(s => s === "measured" || s === "partial") ? "partial" : "unavailable";
        file.status[label] = status;
        file.points.push({ length: p.length ?? null, concurrency: p.concurrency ?? null, status,
          ...(perf ? { performance: perf } : {}), ...(diagnostic ? { profiling: diagnostic } : {}) });
        continue;
      }
      if (file.path === "engine/engine") {
        const engine = row(p.engine);
        status = Array.isArray(engine.series) && engine.series.length ? String(engine.status) : "unavailable";
        values = { engine, ...(engine.rawSeries ? { source: source + "/" + engine.rawSeries } : {}) };
      } else if (file.path === "service/requests") {
        values = p.client ?? null;
      } else if (file.path.startsWith("recommendation/")) {
        values = phase === "performance" ? { ...p, dataMode: metric.dataMode ?? null, sourceRevision: metric.sourceRevision ?? null, generatedManifestSha256: metric.generatedManifestSha256 ?? null, northStar: metric.northStar ?? null, fast: metric.fast ?? null } : p;
      } else {
        const section = serviceDiagnosticSection(file.path, row(p.profile), source);
        status = section.status;
        file.status[label] = status;
        file.points.push({ length: p.length ?? null, concurrency: p.concurrency ?? null, status, profiling: { ...section, source } });
        continue;
      }
      file.status[label] = status;
      file.points.push({ length: p.length ?? null, concurrency: p.concurrency ?? null, status, [phase]: { status, source, values } });
    }
  }
  return files;
}
