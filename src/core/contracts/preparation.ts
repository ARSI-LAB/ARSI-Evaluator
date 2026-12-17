import type { UnitPlan } from "./benchmark.js";
import type { Failure, PreparationRound, UnitPreparationTiming } from "./result.js";
import type { PreparedUnit } from "./protocol.js";
import type { RunStore } from "./run-store.js";
import type { ProgressListener } from "../progress/progress.js";
import type { EffectiveConfig } from "./config.js";

export type UnitPreparationContext = {
  roundId: string;
  attemptId?: string;
  timing?: UnitPreparationTiming;
  concurrency: number;
  defaultTimeoutSeconds: number;
  environmentTimeoutSeconds?: number;
  /** Owns shared runtime description work independently of any one waiting task. */
  roundSignal: AbortSignal;
};

export type UnitPreparer = (unit: PreparedUnit, signal: AbortSignal, context: UnitPreparationContext) => Promise<PreparedUnit>;

export type ReadyUnit = { unit: PreparedUnit; timing: UnitPreparationTiming; failure?: Failure };

export type PreparationPipeline = {
  units: AsyncIterable<ReadyUnit>;
  completion: Promise<void>;
  roundId: string;
  cancel(reason?: unknown): void;
};

export type PreparationContext = {
  previous: PreparationRound[];
  settings?: NonNullable<EffectiveConfig["run"]["preparation"]>;
  onError?: "abort" | "continue";
  sensitiveValues: readonly string[];
  onProgress?: ProgressListener;
  store: Pick<RunStore, "updateRun">;
  prepareUnit: UnitPreparer;
};

export type UnitPlacement = { unitId: string; nodeId: string };

export type ScheduledPreparation = (
  | { units: UnitPlan["units"]; pipeline?: never }
  | { pipeline: PreparationPipeline; units?: never }
) & { placements?: UnitPlacement[] };
