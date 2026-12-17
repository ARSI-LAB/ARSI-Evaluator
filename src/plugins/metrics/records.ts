import { selectAttemptRecords } from "../../core/results/unit-result-resolver.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import type { AttemptRecord, ResultSnapshot } from "../../core/contracts/result.js";
import { isInvalidEvaluation } from "../../core/results/evaluation-outcome.js";

/** A corrupt snapshot is an error, not an opportunity to silently change its denominator. */
export function selectedRecords(snapshot: ResultSnapshot): AttemptRecord[] {
  if (snapshot.attemptHistory) {
    const current = selectAttemptRecords(snapshot.run, snapshot.attemptHistory);
    if (fingerprintConfig(current) !== fingerprintConfig(snapshot.records)) throw new Error("Snapshot current results differ from attempt history");
  }
  const selected = new Set(snapshot.run.units.map(unit => unit.id));
  const seen = new Set<string>();
  if (selected.size !== snapshot.run.units.map(unit => unit.id).length) throw new Error("Duplicate selected task ID");
  for (const record of snapshot.records) {
    if (!selected.has(record.key.unitId) || record.key.runId !== snapshot.run.runId)
      throw new Error("Record does not belong to the selected run");
    if (seen.has(record.key.unitId)) throw new Error("Duplicate task record in snapshot");
    seen.add(record.key.unitId);
  }
  const pending = new Set(snapshot.pendingUnitIds);
  if (pending.size !== snapshot.pendingUnitIds.length || [...pending].some(id => !selected.has(id)))
    throw new Error("Invalid pending task IDs");
  return snapshot.records;
}

export function scoringRecords(snapshot: ResultSnapshot) {
  const all = selectedRecords(snapshot);
  const pending = new Set(snapshot.pendingUnitIds);
  const invalid = all.filter(record => isInvalidEvaluation(record) ||
    (record.executionStatus === "cancelled" && !pending.has(record.key.unitId))).length;
  return { records: all.filter(record => record.executionStatus !== "cancelled" && !isInvalidEvaluation(record)),
    selected: snapshot.run.units.map(unit => unit.id).length, denominator: snapshot.run.units.map(unit => unit.id).length - invalid, invalid };
}
