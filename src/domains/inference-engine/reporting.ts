import { diagnosticBlocks } from "../shared/report-blocks.js";
import { recommendationDataSource, profilingTable } from "../../domains/inference-engine/reporters/recommendation-collections.js";
import { renderRecommendationTable } from "../../domains/inference-engine/reporters/recommendation-table.js";
import { renderAgentXTables } from "../../domains/inference-engine/reporters/agentx-tables.js";
import { expectRecord } from "../../core/validation/input.js";
import { parseAgentXSummary } from "../../domains/inference-engine/benchmarks/agentx/evidence/summary.js";
import { unitDigest } from "../../core/artifacts/artifacts.js";
import type { ReportContributor, UnitReportTarget } from "../../core/contracts/reporter.js";
import type { MetricResults } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";

export const reporting = {
  renderedMetrics: ["agentx-performance", "recommendation-performance", "recommendation-profiling"],
  id: "inference",
  labels: { unit: "个测量点", activity: "测量", assessment: "测量", score: "评分（不适用）", summary: "性能测量已完成。", index: "AgentX 评测报告目录" },
  sections({ snapshot, metrics }) {
    return [{ id: "performance", blocks: diagnosticBlocks([
      ...renderAgentXTables(metrics["agentx-performance"]),
      ...recommendationDataSource(snapshot), ...renderRecommendationTable(metrics["recommendation-performance"]),
      ...profilingTable(metrics["recommendation-profiling"]),
    ]) }];
  },
  unitReports(snapshot: ResultSnapshot, metrics: MetricResults): UnitReportTarget[] {
    const value = metrics["agentx-performance"];
    if (snapshot.run.units.length < 2 || value === undefined) return [];
    const metric = expectRecord(value, "agentx-performance metric");
    if (metric.applicable !== true) return [];
    if (!Array.isArray(metric.points)) throw new TypeError("Invalid AgentX report points");
    const points = metric.points.map(value => expectRecord(value, "AgentX report point"));
    // A collection joins results from multiple attempts. Render the full snapshot
    // so a point's baseline and device evidence stay together in the same report.
    if (points.some(point => Array.isArray(point.collections))) return [];
    return snapshot.run.units.map(unit => unit.id).map(unitId => {
      const point = points.find(point => point.unitId === unitId);
      const summary = point?.measurement == null ? null : parseAgentXSummary(point.measurement);
      const concurrency = summary?.measuredConcurrency ?? summary?.workload.concurrency ?? /-c([1-9]\d*)$/u.exec(unitId)?.[1];
      return { unitId, id: concurrency === undefined ? `task-${unitDigest(unitId)}` : `c${concurrency}`,
        title: concurrency === undefined ? unitId : `AgentX c${concurrency}` };
    });
  }

} satisfies ReportContributor;
