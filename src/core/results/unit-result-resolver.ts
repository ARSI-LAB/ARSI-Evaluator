import type { AttemptRecord, AttemptSummary, RunManifest } from "../contracts/result.js";
import { assertAttemptRecord } from "./record-validation.js";
import { hasUnconfirmedCleanup, isEvaluationComplete } from "./evaluation-outcome.js";
import { ResumeError } from "../recovery/resume-error.js";

/** Allocation ordinals, never filesystem timestamps, select the current attempt. */
export function selectAttemptRecords(run: RunManifest, attempts: AttemptSummary[]): AttemptRecord[] {
  const selected = new Set(run.units.map(unit => unit.id));
  const groups = new Map<string, AttemptSummary[]>();
  for (const item of attempts) {
    if (item.key.runId !== run.runId || !selected.has(item.key.unitId) || !item.key.attemptId)
      throw new ResumeError("STORE_RECORD_INVALID", "Attempt identity differs from locked run selection");
    const group = groups.get(item.key.unitId) ?? [];
    if (!Number.isSafeInteger(item.ordinal) || item.ordinal < 1)
      throw new ResumeError("STORE_RECORD_INVALID", "Invalid or duplicate attempt ordinal");
    if (item.record) {
      assertAttemptRecord(item.record, run.protocol);
      if (
        item.record.key.runId !== item.key.runId ||
        item.record.key.unitId !== item.key.unitId ||
        item.record.key.attemptId !== item.key.attemptId
      )
        throw new ResumeError("STORE_RECORD_INVALID", "Record identity differs from its allocation");
    }
    group.push(item);
    groups.set(item.key.unitId, group);
  }
  const records: AttemptRecord[] = [];
  for (const unitId of run.units.map(unit => unit.id)) {
    const group = groups.get(unitId) ?? [];
    if (group.length > 1) {
      if (new Set(group.map(item => item.ordinal)).size !== group.length)
        throw new ResumeError("STORE_RECORD_INVALID", "Invalid or duplicate attempt ordinal");
      if (new Set(group.map(item => item.key.attemptId)).size !== group.length)
        throw new ResumeError("STORE_RECORD_INVALID", "Duplicate attempt identity");
    }
    // Retries keep the full attempt history, so several terminal records per
    // unit are legitimate; the completed one wins and must stay the latest.
    const resolved = group.filter(item => item.record && item.record.executionStatus !== "cancelled");
    const completed = resolved.filter(item => isEvaluationComplete(item.record!));
    if (completed.length > 1)
      throw new ResumeError("STORE_RECORD_INVALID", `Conflicting completed attempts for ${unitId}`);
    if (completed.length === 1 && resolved.some(item => item.ordinal > completed[0]!.ordinal)) {
      throw new ResumeError("STORE_RECORD_INVALID", `Conflicting attempts recorded after completion for ${unitId}`);
    }
    const latest = group.reduce<AttemptSummary | undefined>(
      (value, item) => (!value || item.ordinal > value.ordinal ? item : value),
      undefined,
    );
    const record = completed[0]?.record ?? latest?.record;
    if (record) records.push(structuredClone(record));
  }
  return records;
}


export function resolveRunStatus(snapshot: { run: RunManifest; records: AttemptRecord[]; pendingUnitIds: string[] }): RunManifest["status"] {
  if (!snapshot.run.source || snapshot.run.failure || snapshot.pendingUnitIds.length ||
      snapshot.records.length !== snapshot.run.units.length || snapshot.records.some(record => !isEvaluationComplete(record) || hasUnconfirmedCleanup(record))) return "error";
  return "completed";
}
