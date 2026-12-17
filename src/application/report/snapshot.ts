import { assertJsonValue } from "../../core/validation/input.js";
import type { PreparationRound, ResultSnapshot } from "../../core/contracts/result.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import { resolveRunStatus } from "../../core/results/unit-result-resolver.js";

function preparationForTask(round: PreparationRound, unitId: string): PreparationRound {
  const tasks = round.tasks?.filter(task => task.unitId === unitId);
  const timing = tasks?.[0];
  const { error: _error, failure: _failure, ...rest } = round;
  let status: PreparationRound["status"] = "preparing";
  if (timing?.status === "ready" || timing?.status === "error" || timing?.status === "cancelled") status = timing.status;
  return { ...rest, unitIds: [unitId],
    ...(tasks ? { tasks } : {}),
    ...(round.placements ? { placements: round.placements.filter(item => item.unitId === unitId) } : {}),
    startedAt: timing?.queuedAt ?? round.startedAt,
    finishedAt: timing?.finishedAt ?? null,
    status,
    ...(timing?.error ? { error: timing.error } : {}),
    ...(timing?.failure ? { failure: timing.failure } : {}),
  };
}

/** Select before computing metrics, including accounting for previous attempts. */
export function unitReportSnapshot(snapshot: ResultSnapshot, unitId: string): ResultSnapshot {
  if (!snapshot.run.units.map(unit => unit.id).includes(unitId)) throw new TypeError(`Unknown report task: ${unitId}`);
  const scoped = { ...snapshot, run: { ...snapshot.run } };
  scoped.records = scoped.records.filter(record => record.key.unitId === unitId);
  scoped.pendingUnitIds = scoped.pendingUnitIds.filter(id => id === unitId);
  if (scoped.attemptHistory) scoped.attemptHistory = scoped.attemptHistory.filter(attempt => attempt.key.unitId === unitId);
  scoped.run.units = snapshot.run.units.filter(unit => unit.id === unitId);
  if (scoped.run.preparationRounds) scoped.run.preparationRounds = scoped.run.preparationRounds
    .filter(round => round.unitIds.includes(unitId)).map(round => preparationForTask(round, unitId));
  if (scoped.run.remoteAttempts) scoped.run.remoteAttempts = scoped.run.remoteAttempts.filter(attempt => attempt.key.unitId === unitId);
  // Parent failures and wall time belong to the index, not to a different task.
  delete scoped.run.failure;
  delete scoped.run.initializationFailures;
  const record = scoped.records[0];
  scoped.run.startedAt = record?.startedAt ?? scoped.run.startedAt;
  scoped.run.finishedAt = record?.finishedAt ?? null;
  scoped.run.durationMs = record?.durationMs ?? null;
  scoped.run.status = record?.executionStatus === "cancelled" ? "cancelled" : resolveRunStatus(scoped);
  if (!record && snapshot.run.status === "running") scoped.run.status = "running";
  const { digest: _digest, ...value } = scoped;
  assertJsonValue(value, "task report snapshot");
  scoped.digest = fingerprintConfig(value);
  // Copy only this task's evidence, keeping nested metadata isolated from the parent.
  return structuredClone(scoped);
}
