import type { Failure } from "./result.js";
import type { UnitTask } from "./protocol.js";

export type BenchmarkRunPlan<T extends UnitTask = UnitTask> = {
  tasks: T[];
  /** Task-local metadata failures; together with tasks, exactly covers the selection. */
  preparationFailures?: { taskId: string; failure: Failure }[];
  preparation: { defaultTimeoutSeconds: number };
  policy: {
    version: string;
    source: string;
  };
};

export type UnitPlan = BenchmarkRunPlan<UnitTask>;
