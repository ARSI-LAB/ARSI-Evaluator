import type { AttemptKey, AttemptPaths, AttemptRecord, Failure } from "../contracts/result.js";
import type { RunStore } from "../contracts/run-store.js";
import { buildFileManifest } from "../artifacts/artifacts.js";
import { normalizeFailure } from "../errors/classify.js";

/** Coordinator evidence of infrastructure failure; never impersonates a worker verdict. */
export async function saveInvalidAttempt(
  store: RunStore,
  key: AttemptKey,
  paths: AttemptPaths,
  startedAt: string,
  errors: Failure[],
): Promise<AttemptRecord> {
  const finishedAt = new Date().toISOString();
  const files = await buildFileManifest(paths.root, []);
  const record: AttemptRecord = {
    key, schemaVersion: 3, errors: errors.map(error => normalizeFailure(error)),
    executionStatus: "failed", assessment: { status: "unavailable", reason: errors[0]?.code ?? "No worker result" },
    cleanupStatus: errors.some(error => error.phase === "cleanup") ? "unconfirmed" : "cleaned",
    collection: { trajectory: "missing", artifacts: "missing" },
    environments: { solve: null, verify: null }, startedAt, finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)), phaseDurationMs: {},
  };
  await store.commit(record, files);
  return record;
}
