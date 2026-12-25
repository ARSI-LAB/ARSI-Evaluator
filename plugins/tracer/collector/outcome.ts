import { assertAttemptRecord, isEvaluationComplete, projectHarnessEvidence } from "arsi-evaluator";

import { inferenceMetrics } from "./inference-metrics.js";

type Obj = Record<string, unknown>;

/** Correctness and reward are independent. A missing measurement stays null. */
export function outcomeFromResult(value: unknown, observations?: unknown, harnessAttempt = false): Obj | null {
  try { assertAttemptRecord(value); } catch { return null; }
  const { key, executionStatus, assessment, accounting, result } = value;
  const valid = assessment.status === "valid" ? assessment : undefined;
  const payload = result?.payload;
  let harness: ReturnType<typeof projectHarnessEvidence> | undefined;
  if (result?.schema === "harness.result" || !result && (harnessAttempt || observations !== undefined)) {
    try { harness = projectHarnessEvidence(value, observations); }
    catch { return null; }
  }
  const verdict = payload && typeof payload === "object" && !Array.isArray(payload)
    ? result?.schema === "operator.evaluation" ? payload : null
    : null;
  return {
    kind: "outcome",
    run_id: key.runId,
    attempt_id: key.attemptId,
    task_id: key.unitId,
    success: valid?.passed ?? null,
    reward: valid?.score ?? null,
    assessment: assessment.status,
    cost_usd: accounting?.observations.find(m => m.id === "cost" && m.unit === "USD" && m.source === "executor")?.value ?? null,
    tokens: accounting ? Object.fromEntries(accounting.observations.filter(m => m.unit === "token" && m.source === "executor" && !m.stage).map(m => [m.id, m.value])) : null,
    status: executionStatus,
    complete: isEvaluationComplete(value),
    latency_ms: value.durationMs, started_at: value.startedAt, finished_at: value.finishedAt,
    phase_ms: value.phaseDurationMs, stage_ms: value.stageDurationMs, queue_ms: value.readiness?.queueDurationMs ?? null,
    error_codes: value.errors.map(item => item.code), warnings: value.warnings?.map(item => item.code) ?? [],
    accounting_complete: accounting?.complete ?? null,
    ...(result?.schema === "inference.measurement" && { measurements: inferenceMetrics(payload) }),
    cleanup: value.cleanupStatus, evidence: value.collection, stages: value.stages,
    ...(harness && { harness, harnessSkills: [...new Set(harness.resources?.items
      .filter(item => item.type === "skill").map(item => item.name))] }),
    verdict_details: harness ? {
      coverage: harness.verification.overall.coverage,
      failedChecks: harness.verification.overall.checks?.filter(check => check.status === "failed").slice(0, 16),
      components: harness.verification.overall.components?.slice(0, 16),
    } : verdict && typeof verdict === "object" && !Array.isArray(verdict) ? verdict.details ?? null : null,
  };
}
