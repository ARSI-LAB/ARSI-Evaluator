import type { Failure } from "./result.js";
import type { PreparedUnit } from "./protocol.js";

export type BenchmarkRunPlan<T extends PreparedUnit = PreparedUnit> = {
  units: T[];
  /** Task-local metadata failures; together with units, exactly covers the selection. */
  preparationFailures?: { unitId: string; failure: Failure }[];
  preparation: { defaultTimeoutSeconds: number };
  policy: {
    version: string;
    source: string;
  };
};

export type UnitPlan = BenchmarkRunPlan<PreparedUnit>;
