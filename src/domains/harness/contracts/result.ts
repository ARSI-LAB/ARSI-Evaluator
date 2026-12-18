import type { AttemptRecord, Failure, Usage } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import type { VerifyResult } from "../../shared/verdict.js";

export type SolveResult = {
  finalText: string;
  usage: Usage;
  /** Versioned, credential-free observations for verification and offline metrics. */
  observations?: JsonValue;
};

export type AttemptStepResult = {
  accounting?: NonNullable<AttemptRecord["accounting"]>;
  name: string;
  solve: SolveResult | null;
  verdict: VerifyResult | null;
  errors: Failure[];
  startedAt: string;
  finishedAt: string;
  evidencePath: string;
};
