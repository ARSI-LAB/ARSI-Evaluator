import type { ExecutionConfig } from "../core/contracts/config.js";
import type { Deployment } from "./deployment.js";
import type { BenchmarkSelection } from "./user-schema.js";

import type { JsonValue } from "../core/contracts/task.js";

export type LoadedConfig = ExecutionConfig & {
  requirements?: Partial<import("../core/contracts/diagnostics.js").NetworkProbePlan>[];
  deployment?: Deployment;
  publicExperiment?: JsonValue;
  /** Some protocols are declared by the public profile, not the underlying plugin. */
  publicBenchmark?: Omit<BenchmarkSelection, "config">;
  /** Input names for inspection and export. Workers receive only resolved services. */
  serviceGateways?: Record<string, string>;
};
