import { attemptStatus, inferenceResult } from "arsi-evaluator";
import type { AttemptRecord, ResultSnapshot } from "arsi-evaluator";

export function recordsByTask(snapshot: ResultSnapshot): Map<string, AttemptRecord> {
  const selected = new Set(snapshot.run.units.map(unit => unit.id));
  if (selected.size !== snapshot.run.units.length) throw new TypeError("Duplicate selected task ID");
  const records = new Map<string, AttemptRecord>();
  // The store owns retry selection. Attempt history must not change its selected records here.
  for (const record of snapshot.records) {
    if (record.result && record.result.schema !== snapshot.run.protocol.resultSchema) throw new TypeError("Record schema differs from the run");
    if (record.key.runId !== snapshot.run.runId || !selected.has(record.key.unitId))
      throw new TypeError("Record does not belong to the selected run/task");
    if (records.has(record.key.unitId)) throw new TypeError("Duplicate task record in snapshot");
    inferenceResult(record);
    records.set(record.key.unitId, record);
  }
  const pending = new Set(snapshot.pendingUnitIds);
  if (pending.size !== snapshot.pendingUnitIds.length || [...pending].some(id => !selected.has(id)))
    throw new TypeError("Invalid pending task IDs");
  return records;
}

export function pointStatus(record: AttemptRecord | undefined): string {
  if (!record) return "pending";
  if (record.executionStatus !== "completed") return attemptStatus(record);
  return (record.collection.groups["work-products"]?.status ?? "not-produced") === "complete" && record.assessment.status === "valid" && inferenceResult(record)?.verdict?.passed === null && inferenceResult(record)?.measurement?.observations != null ? "completed" : "incomplete";
}
