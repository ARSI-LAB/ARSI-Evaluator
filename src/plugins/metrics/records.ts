import { selectAttemptRecords } from "../../core/results/task-result-resolver.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import type { AttemptRecord, ResultSnapshot } from "../../core/contracts/result.js";
import { isInvalidEvaluation } from "../../core/results/evaluation-outcome.js";

/** A corrupt snapshot is an error, not an opportunity to silently change its denominator. */
export function selectedRecords(snapshot: ResultSnapshot): AttemptRecord[] {
  if (snapshot.attemptHistory) {
    const current = selectAttemptRecords(snapshot.run, snapshot.attemptHistory);
    if (fingerprintConfig(current) !== fingerprintConfig(snapshot.records)) throw new Error("Snapshot current results differ from attempt history");
  }
  const selected = new Set(snapshot.run.taskIds);
  const seen = new Set<string>();
  if (selected.size !== snapshot.run.taskIds.length) throw new Error("Duplicate selected task ID");
  for (const record of snapshot.records) {
    if (!selected.has(record.key.taskId) || record.key.runId !== snapshot.run.runId)
      throw new Error("Record does not belong to the selected run");
    if (seen.has(record.key.taskId)) throw new Error("Duplicate task record in snapshot");
    seen.add(record.key.taskId);
  }
  const pending = new Set(snapshot.pendingTaskIds);
  if (pending.size !== snapshot.pendingTaskIds.length || [...pending].some(id => !selected.has(id)))
    throw new Error("Invalid pending task IDs");
  return snapshot.records;
}

export function scoringRecords(snapshot: ResultSnapshot) {
  const all = selectedRecords(snapshot);
  const pending = new Set(snapshot.pendingTaskIds);
  const invalid = all.filter(record => isInvalidEvaluation(record) ||
    (record.executionStatus === "cancelled" && !pending.has(record.key.taskId))).length;
  return { records: all.filter(record => record.executionStatus !== "cancelled" && !isInvalidEvaluation(record)),
    selected: snapshot.run.taskIds.length, denominator: snapshot.run.taskIds.length - invalid, invalid };
}
