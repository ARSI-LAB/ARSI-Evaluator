import { createHash } from "node:crypto";
import { harnessResult } from "../../../src/domains/harness/result.js";
import { classifyError } from "../../../src/core/errors/classify.js";
import { EvaluatorError } from "../../../src/core/errors/evaluator-error.js";
import type { ErrorCode } from "../../../src/core/errors/registry.js";
import type { Phase } from "../../../src/core/contracts/result.js";
import type { AttemptKey, AttemptRecord, RunManifest } from "../../../src/index.js";

export const harnessIdentity: import("../../../src/index.js").ProtocolIdentity = {
  name: "harness", version: "3", root: "tasks", recovery: "resume", subject: "fixture",
  resultSchema: "harness.result", resultVersion: 1, layoutVersion: 2,
};
export const inferenceIdentity: import("../../../src/index.js").ProtocolIdentity = {
  name: "infer-engine", version: "3", root: "measurements", recovery: "single-run", subject: "fixture",
  resultSchema: "inference.measurement", resultVersion: 1, layoutVersion: 2,
};
export const operatorIdentity: import("../../../src/index.js").ProtocolIdentity = {
  name: "operator", version: "3", root: "kernels", recovery: "resume", subject: "fixture",
  resultSchema: "operator.evaluation", resultVersion: 2, layoutVersion: 2,
};

export const storeRun: RunManifest = {
  schemaVersion: 4, preparationKind: "on-demand", protocol: harnessIdentity, runId: "run-1", source: { source: "fixture", revision: "fixed", files: [], metadata: {} },
  units: ["../../题目 a", "b"].map(id => ({ id, directory: createHash("sha256").update(id).digest("hex"), dimensions: null })), configFingerprint: "config-hash", pluginVersions: { fixture: "1" },
  startedAt: "2026-09-18T00:00:00.000Z", finishedAt: null, durationMs: null, status: "running",
};
export const storeKey: AttemptKey = { runId: "run-1", unitId: "../../题目 a", attemptId: "attempt-1" };
export function fixtureTrajectory(sequence: number[] = [1, 2], key: AttemptKey = storeKey): string {
  const timestamp = "2026-09-18T00:00:00.000Z";
  const complete = sequence.length > 1;
  return JSON.stringify({
    schema_version: "ATIF-v1.7", session_id: key.attemptId, trajectory_id: key.attemptId,
    agent: { name: "fixture", version: "1" }, final_metrics: { total_steps: sequence.length },
    steps: sequence.map(step_id => ({ step_id, timestamp, source: "agent", message: "fixture" })),
    extra: { revision: sequence.length, started_at: timestamp, ended_at: timestamp, run_id: key.runId,
      task_id: key.unitId, attempt_id: key.attemptId, complete, status: complete ? "completed" : "running" },
  });
}
export function storeRecord(key: AttemptKey = storeKey): AttemptRecord {
  return {
    key, schemaVersion: 4, executionStatus: "completed", assessment: { status: "valid", passed: true, score: 1 }, cleanupStatus: "cleaned",
    result: { schema: "harness.result", version: 1, payload: {
      solve: { finalText: "Answer: 42", usage: { inputTokens: null, outputTokens: null, totalTokens: null } },
      verdict: { score: 1, passed: true, details: {} },
    } }, errors: [],
    collection: { status: "not-produced", groups: {} }, environments: { solve: null, verify: null },
    startedAt: "2026-09-18T00:00:00.000Z", finishedAt: "2026-09-18T00:00:01.000Z", durationMs: 1000, phaseDurationMs: { execute: 900 }, stageDurationMs: { solve: 900 },
  };
}

export const fixtureFailure = (phase: Phase | "solve" | "verify", code: ErrorCode, message: string) =>
  classifyError(new EvaluatorError(code, message), phase === "solve" || phase === "verify" ? { phase: "execute", stage: phase, service: phase === "solve" ? "model" : "verifier" } : { phase });

export function measurementRecord(key: AttemptKey = storeKey): AttemptRecord {
  return { ...storeRecord(key), assessment: { status: "valid" },
    result: { schema: "inference.measurement", version: 1, payload: {
      measurement: { summary: "Measurement", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: null },
      verdict: { passed: null, details: {} },
    } } };
}

export function kernelRecord(key: AttemptKey, verdict: import("../../../src/index.js").VerifyResult): AttemptRecord {
  return { ...storeRecord(key), assessment: { status: "valid", ...(verdict.passed !== null && { passed: verdict.passed }),
      ...(verdict.score !== undefined && { score: verdict.score }) },
    result: { schema: "operator.evaluation", version: 2, payload: verdict } };
}

export function setHarnessVerdict(record: AttemptRecord, verdict: import("../../../src/index.js").VerifyResult): void {
  const data = harnessResult(record);
  if (!data) throw new TypeError("Expected harness fixture");
  data.verdict = verdict;
  record.assessment = { status: "valid", ...(verdict.passed !== null && { passed: verdict.passed }),
    ...(verdict.score !== undefined && { score: verdict.score }) };
}
