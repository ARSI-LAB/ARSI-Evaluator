import { assertAtif } from "../../../core/artifacts/read-atif.js";
import { inlineObservationText, OBSERVATION_BYTES, OBSERVATION_KIND, parseObservations } from "../../../core/artifacts/request-observations.js";
import type { FileEntry } from "../../../core/contracts/result.js";
import { isHarnessObservations } from "./validation.js";
import { localId, record } from "./safety.js";
import { EvidenceReadError, protectedRead, rejectRead, type EvidenceReader, type ReadAttempt } from "../../../plugins/stores/evidence-reader.js";

export async function optional<T>(signal: AbortSignal | undefined, read: () => Promise<T>) {
  try { return { data: await protectedRead(signal, read), status: "ok" as const }; }
  catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof EvidenceReadError) || error.code === "snapshot_changed" || error.code === "denied") throw error;
    return { status: error.code };
  }
}

function files(attempt: ReadAttempt) {
  return attempt.files ?? rejectRead(attempt.fileIssue ?? "missing");
}

export function singleton(entries: FileEntry[]): FileEntry {
  if (entries.length !== 1) rejectRead(entries.length ? "integrity_failure" : "missing");
  return entries[0] ?? rejectRead();
}

export async function readObservations(reader: EvidenceReader, attempt: ReadAttempt) {
  const entry = singleton(files(attempt).files.filter(file => file.kind === "harness-observations"));
  if (entry.format !== "json" || entry.required !== false || entry.stage !== undefined) rejectRead();
  const value: unknown = JSON.parse(await reader.text(attempt, entry, 256 * 1024));
  if (record(value) && value.schemaVersion !== 1) rejectRead("unsupported");
  if (!isHarnessObservations(value, attempt.key)) rejectRead();
  return value;
}

export async function readRequests(reader: EvidenceReader, attempt: ReadAttempt) {
  const inventory = files(attempt);
  const entries = inventory.files.filter(file => file.kind === OBSERVATION_KIND);
  if (inventory.inlineObservations !== undefined) {
    if (entries.length) rejectRead();
    return parseObservations(inlineObservationText(inventory.inlineObservations), attempt.key);
  }
  const entry = singleton(entries);
  if (entry.format !== "jsonl") rejectRead("unsupported");
  return parseObservations(await reader.text(attempt, entry, OBSERVATION_BYTES), attempt.key);
}

export function trajectories(attempt: ReadAttempt) {
  return files(attempt).files.filter(file => file.kind === "trajectory" && file.format === "atif");
}

export async function readTrajectory(reader: EvidenceReader, attempt: ReadAttempt, requested?: FileEntry) {
  const entries = trajectories(attempt);
  const primary = entries.filter(file => file.primary === true);
  // Legacy single-step ATIF registrations did not always carry the primary marker.
  const legacy = entries.length === 1 && entries[0]?.primary === undefined && entries[0]?.stage === undefined;
  const entry = requested ?? singleton(legacy ? entries : primary);
  if (!entries.includes(entry) || entry.primary && primary.length !== 1) rejectRead();
  const raw: unknown = JSON.parse(await reader.text(attempt, entry, 32 * 1024 * 1024));
  if (record(raw) && raw.schema_version !== "ATIF-v1.7") rejectRead("unsupported");
  assertAtif(raw, attempt.key);
  if (entry.primary || legacy ? raw.extra.step_path !== undefined || entry.stage !== undefined :
    !localId(entry.stage) || raw.extra.step_path !== "steps/" + entry.stage) rejectRead();
  const ids = new Set<number>();
  for (const step of raw.steps) {
    if (!Number.isSafeInteger(step.step_id) || step.step_id < 1 || ids.has(step.step_id)) rejectRead();
    ids.add(step.step_id);
  }
  return raw;
}
