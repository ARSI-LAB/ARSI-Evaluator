import type { MetricResults } from "./metrics.js";
import type { ResultSnapshot } from "./result.js";

export type UnitReportTarget = { id: string; unitId: string; title: string };
export type ReportContext = { unitId: string; evidenceRoot: string };
export type UnitReportDocument = UnitReportTarget & {
  snapshotDigest: string;
  metrics: MetricResults;
  markdown: string;
};

export interface Reporter {
  /** Optional independent reports; each target selects exactly one persisted task. */
  unitReports?(snapshot: ResultSnapshot, metrics: MetricResults): UnitReportTarget[];
  render(snapshot: ResultSnapshot, metrics: MetricResults, context?: ReportContext): Promise<string>;
}
