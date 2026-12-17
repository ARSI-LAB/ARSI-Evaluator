import type { MetricResults, PublishedMetric } from "./metrics.js";
import type { ResultSnapshot } from "./result.js";

export type UnitReportTarget = { id: string; unitId: string; title: string };
export type ReportContext = { unitId: string; evidenceRoot: string };
export type UnitReportDocument = UnitReportTarget & {
  snapshotDigest: string;
  files: PublishedMetric[];
  markdown: string;
};

export type ReportBundle = {
  snapshotDigest: string;
  files: PublishedMetric[];
  markdown: string | null;
  documents: UnitReportDocument[];
  mode: "update" | "resume";
};

export type ReportLink = { label: string; path: string };
export type ReportCell = string | number | ReportLink | { parts: readonly (string | ReportLink | { code: string })[] };
export type ReportBlock =
  | { type: "heading"; level: 2 | 3 | 4; text: string }
  | { type: "text"; text: ReportCell }
  | { type: "notice"; text: string; severity: "info" | "warning" }
  | { type: "list"; items: readonly ReportCell[] }
  | { type: "evidence"; label: string; path: string }
  | { type: "table"; columns: readonly string[]; rows: readonly (readonly ReportCell[])[] };

export type ReportSection = {
  id: string;
  order?: number;
  blocks: readonly ReportBlock[];
};
export type ReportContributionContext = { snapshot: ResultSnapshot; metrics: MetricResults; evidenceRoot: string };
export interface ReportContributor {
  readonly id: string;
  readonly renderedMetrics?: readonly string[];
  readonly labels?: {
    unit: string; activity: string; assessment: string; score?: string; summary?: string; index?: string;
    durations?: readonly { phase: string; label: string }[];
    groups?: Readonly<Record<string, string>>;
  };
  sections(context: ReportContributionContext): ReportSection[] | Promise<ReportSection[]>;
  unitReports?(snapshot: ResultSnapshot, metrics: MetricResults): UnitReportTarget[];
}
export interface Reporter {
  configure?(contributors: readonly ReportContributor[]): void;
  /** Optional independent reports; each target selects exactly one persisted task. */
  unitReports?(snapshot: ResultSnapshot, metrics: MetricResults): UnitReportTarget[];
  render(snapshot: ResultSnapshot, metrics: MetricResults, context?: ReportContext): Promise<string>;
}
