import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import type { UnitSource } from "../../../core/contracts/protocol.js";
import type { PreparedTask } from "./task.js";
import type { AttemptStepResult, SolveResult } from "./result.js";
import type { VerifyResult } from "../../shared/verdict.js";
import type { VerificationRuntime } from "./verification-runtime.js";

export interface HarnessBenchmark extends UnitSource<PreparedTask> {
  readonly publicEvidence?: import("./observations.js").HarnessDisclosure;
  /** Benchmark-owned reward selection and stop rules after each ordered step. */
  evaluateSteps?(task: PreparedTask, results: AttemptStepResult[]): { verdict: VerifyResult | null; continue: boolean };
  readonly verificationRuntime?: VerificationRuntime;
  /** Grade a workspace without constructing a synthetic solver response. */
  verifyPatch?(task: PreparedTask, session: EnvironmentSession, signal: AbortSignal): Promise<VerifyResult>;
  /** Validate a response. Throw VerificationError to retain incomplete evidence without a score. */
  verify(
    task: PreparedTask,
    result: SolveResult,
    session: EnvironmentSession | null,
    signal: AbortSignal,
  ): Promise<VerifyResult>;
  /** Textual reference answer for held-in evidence. Absent means this benchmark has none. */
  discloseAnswer?(task: PreparedTask): JsonValue | null;
}
