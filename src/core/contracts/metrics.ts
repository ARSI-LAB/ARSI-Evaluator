import type { ResultSnapshot } from "./result.js";
import type { JsonValue } from "./task.js";

export type MetricStatus = "complete" | "partial" | "unavailable" | "disabled" | "not-applicable";
export type MetricDefinition = {
  id: string;
  version: number;
  unit: string;
  population: string;
  aggregation: string;
  samples: number | null;
  source?: string;
  stage?: string;
  direction?: "higher" | "lower";
};
export type MetricFile = {
  category: string;
  group: string;
  version: number;
  status: MetricStatus;
  definitions: MetricDefinition[];
  scope: "selected-results" | "all-attempts";
  reason?: string;
  data: JsonValue;
};
export type PublishedMetric = MetricFile & { provider: string };
export type MetricComputation = { value: JsonValue; files: MetricFile[] };

export interface Metrics {
  readonly reporting?: import("./reporter.js").ReportContributor;
  readonly name: string;
  compute(snapshot: ResultSnapshot): Promise<MetricComputation>;
}

export type MetricResults = Record<string, JsonValue>;
