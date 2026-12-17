import { assertAttemptRecord } from "arsi-evaluator";

type Obj = Record<string, unknown>;

/** Correctness and reward are independent. A missing measurement stays null. */
export function outcomeFromResult(value: unknown): Obj | null {
  try { assertAttemptRecord(value); } catch { return null; }
  const { key, executionStatus, assessment, accounting, result } = value;
  const valid = assessment.status === "valid" ? assessment : undefined;
  const payload = result?.payload;
  const verdict = payload && typeof payload === "object" && !Array.isArray(payload)
    ? result?.schema === "harness.result" ? payload.verdict : result?.schema === "operator.evaluation" ? payload : null
    : null;
  return {
    kind: "outcome",
    run_id: key.runId,
    attempt_id: key.attemptId,
    task_id: key.unitId,
    success: valid?.passed ?? null,
    reward: valid?.score ?? null,
    assessment: assessment.status,
    cost_usd: accounting?.currency === "USD" ? accounting.cost : null,
    tokens: accounting?.usage ?? null,
    status: executionStatus,
    verdict_details: verdict && typeof verdict === "object" && !Array.isArray(verdict) ? verdict.details ?? null : null,
  };
}
