import type { UnitSource } from "../../core/contracts/protocol.js";
import type { EnvironmentSession, EnvironmentSpec } from "../../core/contracts/environment.js";
import type { JsonValue } from "../../core/contracts/task.js";
import type { VerifyResult } from "../shared/verdict.js";

export type PreparedOperatorTask = {
  id: string;
  candidateSha256: string;
  environment: EnvironmentSpec;
  verification: JsonValue;
};

export interface OperatorBenchmark extends UnitSource<PreparedOperatorTask> {
  evaluate(task: PreparedOperatorTask, session: EnvironmentSession, signal: AbortSignal,
    archive?: (value: Record<string, unknown>) => Promise<void>): Promise<VerifyResult>;
}

export function isOperatorBenchmark(source: UnitSource): source is OperatorBenchmark {
  return "evaluate" in source && typeof source.evaluate === "function";
}
