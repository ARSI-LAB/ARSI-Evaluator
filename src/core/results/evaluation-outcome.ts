import type { AttemptRecord } from "../contracts/result.js";

export function isEvaluationComplete(record: AttemptRecord): boolean {
  return record.assessment.status === "valid" &&
    (record.executionStatus === "completed" || record.executionStatus === "timed-out");
}

export function isInvalidEvaluation(record: AttemptRecord): boolean {
  return record.executionStatus !== "cancelled" && !isEvaluationComplete(record);
}

export function attemptStatus(record: AttemptRecord): "completed" | "timeout" | "cancelled" | "unsupported" | "invalid" {
  if (record.executionStatus === "timed-out") return "timeout";
  if (record.executionStatus === "cancelled") return "cancelled";
  if (isEvaluationComplete(record)) return "completed";
  return record.errors[0]?.code === "BENCHMARK_UNSUPPORTED" ? "unsupported" : "invalid";
}

export function attemptTimeoutKind(record: AttemptRecord): "agent" | "infrastructure" | null {
  if (record.executionStatus === "completed" || record.executionStatus === "cancelled") return null;
  const cause = record.errors.findLast(e => e.phase !== "cleanup" && e.code !== "ARTIFACT_COLLECTION_INCOMPLETE");
  if (record.executionStatus === "timed-out") return cause?.code === "SOLVER_AGENT_TIMEOUT" ? "agent" : "infrastructure";
  return cause?.code.endsWith("_TIMEOUT") && cause.code !== "SOLVER_AGENT_TIMEOUT" ? "infrastructure" : null;
}

export function evaluationScore(record: AttemptRecord): number | undefined {
  return record.assessment.status === "valid" ? record.assessment.score : undefined;
}

export function evaluationPassed(record: AttemptRecord): boolean | undefined {
  return record.assessment.status === "valid" ? record.assessment.passed : undefined;
}

export function hasUnconfirmedCleanup(record: Pick<AttemptRecord, "errors" | "cleanupStatus">): boolean {
  return record.cleanupStatus === "unconfirmed" || record.errors.some(error =>
    error.phase === "cleanup" || ["CLEANUP_TIMEOUT", "CLEANUP_FAILED"].includes(error.code));
}
