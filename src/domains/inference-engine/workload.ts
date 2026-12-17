import type { AttemptContext } from "../../core/contracts/component.js";
import type { RuntimeComponent } from "../../core/contracts/component.js";
import type { UnitSource } from "../../core/contracts/protocol.js";
import type { EffectiveConfig } from "../../core/contracts/config.js";
import type { EnvironmentSession, EnvironmentSpec } from "../../core/contracts/environment.js";
import type { JsonValue } from "../../core/contracts/task.js";
import type { Failure, Usage } from "../../core/contracts/result.js";
import type { VerifyResult } from "../shared/verdict.js";

export type Workload = { id: string; label: string; payload?: JsonValue };
export type Measurement = { summary: string; usage: Usage; observations: JsonValue };
export interface PreparedDriver {
  runWorkload(input: Workload, context: AttemptContext): Promise<Measurement>;
  dispose?(signal: AbortSignal): Promise<void>;
}

export interface WorkloadDriver extends RuntimeComponent {
  readonly trajectory?: "atif";
  prepare?(session: EnvironmentSession, context: AttemptContext): Promise<PreparedDriver>;
  runWorkload(input: Workload, session: EnvironmentSession, context: AttemptContext): Promise<Measurement>;
}

export type PreparedWorkload = {
  id: string;
  workload: Workload;
  environment: EnvironmentSpec;
  verification: JsonValue;
  artifactDirectory?: { name: string; requiredFiles: string[]; source?: "driver" };
  steps?: { name: string; task: PreparedWorkload }[];
};

export type MeasurementStep = {
  name: string;
  measurement: Measurement | null;
  verdict: VerifyResult | null;
  errors: Failure[];
  startedAt: string;
  finishedAt: string;
  evidencePath: string;
};

export interface WorkloadBenchmark extends UnitSource<PreparedWorkload> {
  readonly resources?: readonly import("../../core/contracts/resources.js").ResourceDeclaration[];
  requestedMeasurements?(config: EffectiveConfig): string[];
  evaluateSteps?(task: PreparedWorkload, steps: MeasurementStep[]): { verdict: VerifyResult | null; continue: boolean };
  verifyMeasurement(task: PreparedWorkload, result: Measurement, signal: AbortSignal): Promise<VerifyResult>;
}
