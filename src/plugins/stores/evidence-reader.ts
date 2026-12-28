import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { checkedPath, evidencePath, unitDirectory } from "../../core/artifacts/artifacts.js";
import type { ResultCodec } from "../../core/contracts/protocol.js";
import type { AttemptSummary, FileEntry, FileManifest, RunManifest } from "../../core/contracts/result.js";
import { assertCodec, validateDomainRecord } from "../../core/results/codec.js";
import { hasRunFormat } from "../../core/results/run-manifest.js";
import { selectAttemptRecords } from "../../core/results/unit-result-resolver.js";
import { safeId, validateRun } from "./local.js";

export type EvidenceIssue = "denied" | "missing" | "unsupported" | "too_large" | "integrity_failure" | "snapshot_changed" | "invalid_query";

/** Never expose paths, native exceptions or private record fields in a diagnostic. */
export class EvidenceReadError extends Error {
  constructor(readonly code: EvidenceIssue) {
    super("Evidence query failed (" + code + ")");
    this.name = "EvidenceReadError";
  }
}

export function rejectRead(code: EvidenceIssue = "integrity_failure"): never {
  throw new EvidenceReadError(code);
}

export async function protectedRead<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  try {
    const result = await operation();
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof EvidenceReadError) throw error;
    if (error instanceof Error && "code" in error && error.code === "ENOENT") rejectRead("missing");
    rejectRead();
  }
}

function stamp(info: import("node:fs").BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink].join("-");
}

async function identify(root: string, relative: string, directory = false): Promise<string | null> {
  try {
    const info = await lstat(await checkedPath(root, relative), { bigint: true });
    if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) rejectRead();
    return stamp(info);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

// Opening the verified descriptor once prevents switching the content between validation and use.
// Abort and enforce the cap while reading, even if the underlying file grows.
async function read(root: string, path: string, limit: number, signal?: AbortSignal, expected?: FileEntry) {
  const target = await checkedPath(root, path);
  const before = await lstat(target, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || expected && Number(before.size) !== expected.size) rejectRead();
  if (before.size > limit) rejectRead("too_large");
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const identity = stamp(before);
    if (stamp(await file.stat({ bigint: true })) !== identity) rejectRead();
    const data = Buffer.allocUnsafe(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(data, offset, Math.min(128 * 1024, data.length - offset), offset);
      if (!bytesRead) rejectRead();
      offset += bytesRead;
    }
    if (stamp(await file.stat({ bigint: true })) !== identity || await identify(root, path) !== identity) rejectRead();
    const digest = createHash("sha256").update(data).digest("hex");
    if (expected && digest !== expected.sha256) rejectRead();
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(data), identity, digest };
  } finally { await file.close(); }
}

function inventory(text: string): FileManifest {
  const files: FileManifest = JSON.parse(text);
  if (files?.schemaVersion !== 3) rejectRead("unsupported");
  if (!Array.isArray(files.files) || !Array.isArray(files.missing)) rejectRead();
  const seen = new Set<string>();
  for (const entry of [...files.files, ...files.missing]) {
    const path = evidencePath(entry.path);
    if (path !== entry.path || seen.has(path) || /^(?:files|result|allocation)\.json$/iu.test(path)
      || entry.kind !== undefined && typeof entry.kind !== "string"
      || entry.stage !== undefined && typeof entry.stage !== "string"
      || entry.format !== undefined && typeof entry.format !== "string") rejectRead();
    seen.add(path);
  }
  for (const file of files.files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(file.sha256))
      rejectRead();
  }
  return files;
}

export type ReadAttempt = AttemptSummary & {
  selected: boolean;
  root: string;
  files?: FileManifest;
  fileIssue?: EvidenceIssue;
};
type Watch = { path: string; identity: string | null; directory?: true };
type Allocation = { attemptId: string; base: string; committed: boolean; invalidInventory: boolean };

// A bad optional inventory cannot quarantine an otherwise valid formal grade.
async function watchedIdentity(root: string, path: string, directory = false) {
  try { return await identify(root, path, directory); }
  catch (error) {
    if (path.endsWith("/files.json")) return "invalid";
    throw error;
  }
}
type ReadUnit = { id: string; allocations: Allocation[]; changes: Watch[] };

/** Pin the authorized allocation set without decoding results or opening any trajectory.
 * The reader holds no writer lease and never loads a run-supplied plugin. */
export async function openEvidenceReader(directory: string, unitIds: ReadonlySet<string>, codec: ResultCodec, signal?: AbortSignal) {
  const root = resolve(directory);
  const manifest = await read(root, "manifest.json", 64 * 1024 * 1024, signal);
  const run: RunManifest = JSON.parse(manifest.text);
  if (!hasRunFormat(run) || run.protocol?.resultSchema !== codec.schema || run.protocol?.resultVersion !== codec.version)
    rejectRead("unsupported");
  validateRun(run);
  assertCodec(codec, run.protocol);
  const units = run.units.filter(unit => unitIds.has(unit.id));
  const index = new Map<string, ReadUnit>();
  const fingerprint = createHash("sha256").update(manifest.digest);
  for (const unit of units) {
    signal?.throwIfAborted();
    const parent = unitDirectory(run, unit.id) + "/attempts";
    const parentIdentity = await identify(root, parent, true);
    const changes: Watch[] = [{ path: parent, identity: parentIdentity, directory: true }];
    const allocations: Allocation[] = [];
    const entries = parentIdentity ? await readdir(await checkedPath(root, parent)) : [];
    for (const attemptId of entries.sort()) {
      signal?.throwIfAborted();
      safeId(attemptId);
      const base = parent + "/" + attemptId;
      const watch = async (file: string) => {
        const path = base + "/" + file;
        const identity = await watchedIdentity(root, path);
        changes.push({ path, identity });
        return identity;
      };
      if (!await watch("allocation.json")) continue;
      const committed = !!await watch("result.json");
      const invalidInventory = committed && await watch("files.json") === "invalid";
      allocations.push({ base, attemptId, committed, invalidInventory });
    }
    index.set(unit.id, { id: unit.id, allocations, changes });
    fingerprint.update(JSON.stringify([unit.id, changes]));
  }
  async function check(ids: readonly string[]) {
    signal?.throwIfAborted();
    if (await identify(root, "manifest.json") !== manifest.identity) rejectRead("snapshot_changed");
    for (const id of ids) {
      const unit = index.get(id);
      if (!unit) rejectRead("denied");
      for (const watch of unit.changes) {
        signal?.throwIfAborted();
        if (await watchedIdentity(root, watch.path, watch.directory) !== watch.identity) rejectRead("snapshot_changed");
      }
    }
  }
  // Keep only the most recently queried unit. References contain identities, never entire private records.
  let cached: { id: string; history: ReadAttempt[] } | undefined;
  async function attempts(id: string) {
    const item = index.get(id) ?? rejectRead("denied");
    if (cached?.id === id) return cached.history;
    const unit = units.find(row => row.id === id) ?? rejectRead("denied");
    const history: ReadAttempt[] = [];
    for (const { base, attemptId, committed, invalidInventory } of item.allocations) {
      signal?.throwIfAborted();
      const allocation = await read(root, base + "/allocation.json", 64 * 1024, signal);
      const value: AttemptSummary = JSON.parse(allocation.text);
      const key = { runId: run.runId, unitId: id, attemptId };
      if (value.key.runId !== key.runId || value.key.unitId !== key.unitId || value.key.attemptId !== key.attemptId
        || !Number.isFinite(Date.parse(value.allocatedAt))) rejectRead();
      const attempt: ReadAttempt = { key, ordinal: value.ordinal, allocatedAt: value.allocatedAt,
        selected: false, record: null, root: base };
      if (committed) {
        const result = await read(root, base + "/result.json", 32 * 1024 * 1024, signal);
        const record: NonNullable<AttemptSummary["record"]> = JSON.parse(result.text);
        validateDomainRecord(record, run.protocol, codec);
        attempt.record = record;
        try {
          if (invalidInventory) rejectRead();
          const files = await protectedRead(signal, () => read(root, base + "/files.json", 16 * 1024 * 1024, signal));
          attempt.files = inventory(files.text);
        } catch (error) {
          signal?.throwIfAborted();
          attempt.fileIssue = error instanceof EvidenceReadError ? error.code : "integrity_failure";
        }
      }
      history.push(attempt);
    }
    history.sort((left, right) => left.ordinal - right.ordinal);
    const selected = selectAttemptRecords({ ...run, units: [unit] }, history)[0];
    for (const attempt of history) attempt.selected = selected?.key.attemptId === attempt.key.attemptId;
    cached = { id, history };
    return history;
  }
  const allIds = [...index.keys()];
  await check(allIds);
  return {
    run, units, allIds, check, attempts, snapshot: fingerprint.digest("hex"),
    async text(attempt: ReadAttempt, entry: FileEntry, maxBytes: number) {
      if (!attempt.files?.files.includes(entry)) rejectRead("denied");
      return (await read(root, attempt.root + "/" + entry.path, maxBytes, signal, entry)).text;
    },
  };
}

export type EvidenceReader = Awaited<ReturnType<typeof openEvidenceReader>>;
