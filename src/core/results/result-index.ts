import type { ResultSnapshot } from "../contracts/result.js";
import { resultDirectory } from "../artifacts/artifacts.js";

/** Use the resolver's selected records. Allocations alone never imply a verdict. */
export function* resultIndex(snapshot: ResultSnapshot, evidence?: ReadonlyMap<string, string>) {
  const selected = new Map(snapshot.records.map(record => [record.key.unitId, record]));
  const counts = new Map<string, number>();
  for (const { key } of snapshot.attemptHistory ?? [])
    counts.set(key.unitId, (counts.get(key.unitId) ?? 0) + 1);
  const remote = new Map(snapshot.run.remoteAttempts?.map(item => [item.key.unitId, item]));
  for (const { id: unitId, dimensions } of snapshot.run.units) {
    const record = selected.get(unitId);
    const transfer = remote.get(unitId);
    const directory = record && resultDirectory(snapshot.run, record.key);
    const evidenceSha256 = directory && evidence?.get(directory);
    if (directory && evidence && !evidenceSha256) throw new Error("Missing published evidence for " + unitId);
    yield {
      schemaVersion: 2, unitId, dimensions, attemptId: record?.key.attemptId ?? null,
      attemptCount: counts.get(unitId) ?? (record ? 1 : 0),
      executionStatus: record?.executionStatus ?? "pending",
      assessment: record?.assessment ?? { status: "unavailable" },
      durationMs: record?.durationMs ?? null, collection: record?.collection ?? null,
      errorCodes: record?.errors.map(error => error.code) ?? [],
      ...(transfer && (!record || transfer.key.attemptId === record.key.attemptId) ? { remoteStatus: transfer.state } : {}),
      path: directory ? directory + "/result.json" : null,
      ...(evidenceSha256 && { evidenceSha256 }),
    };
  }
}
