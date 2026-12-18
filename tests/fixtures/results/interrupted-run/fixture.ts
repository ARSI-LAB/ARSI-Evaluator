import { createHash } from "node:crypto";
import { harnessResult } from "../../../../src/domains/harness/result.js";
import type { AttemptSummary, AttemptRecord, RunManifest } from "../../../../src/core/contracts/result.js";
import { fixtureFailure, storeRecord, storeRun } from "../store-fixture.js";

export const cancelledRun: RunManifest = { ...storeRun, units: ["a", "b", "c", "d"].map(id => ({ id, directory: createHash("sha256").update(id).digest("hex"), dimensions: null })), status: "cancelled" };
export function attempt(unitId: string, executionStatus: AttemptRecord["executionStatus"] | null, ordinal = 1): AttemptSummary {
  const key = { runId: cancelledRun.runId, unitId, attemptId: `${unitId}-${ordinal}` };
  if (executionStatus === null) return { key, ordinal, allocatedAt: "2026-09-18T00:00:00Z", record: null };
  const record = storeRecord(key);
  record.executionStatus = executionStatus;
  if (executionStatus !== "completed") {
    harnessResult(record)!.solve = null; harnessResult(record)!.verdict = null;
    record.assessment = executionStatus === "timed-out" ? { status: "valid", score: 0, passed: false } : { status: "unavailable", reason: executionStatus };
    record.errors = [fixtureFailure("solve", executionStatus === "timed-out" ? "SOLVER_AGENT_TIMEOUT" : "INTERNAL_ERROR", "fixture execution ended")];
  }
  return { key, ordinal, allocatedAt: "2026-09-18T00:00:00Z", record };
}
export const attemptSummaries = [attempt("a", "completed"), attempt("b", "completed"), attempt("c", "cancelled"), attempt("d", null)];
attemptSummaries[1]!.record!.assessment = { status: "valid", score: 0, passed: false };
harnessResult(attemptSummaries[1]!.record!)!.verdict = { passed: false, score: 0, details: {} };
