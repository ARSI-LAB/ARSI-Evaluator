import { readFile } from "node:fs/promises";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { checkedPath, evidencePath } from "../../../core/artifacts/artifacts.js";
import { assertJsonValue, expectNonEmptyString, expectRecord } from "../../../core/validation/input.js";
import { fingerprintConfig } from "../../../core/results/run-manifest.js";
import { assertAttemptRecord } from "../../../core/results/record-validation.js";
import type { SourceLock } from "../../../core/contracts/task.js";
import type { HarnessBenchmark } from "../contracts/benchmark.js";
import { harnessCodec, harnessResult } from "../result.js";
import { digest, parseHead } from "../execution/patch-grading.js";
import { planBenchmarkRun } from "./plan-run.js";

async function document(root: string, name: string, signal: AbortSignal) {
  const text = await readFile(await checkedPath(root, name), { encoding: "utf8", signal });
  return expectRecord(JSON.parse(text), name);
}

type SourceAttempt = { unitId: string; runId: string; attemptId: string; directory: string; evidenceSha256?: string };

async function inventory(root: string, lock: SourceLock, signal: AbortSignal) {
  const manifest = await document(root, "manifest.json", signal);
  const publication = await document(root, "publication.json", signal);
  const protocol = expectRecord(manifest.protocol, "protocol");
  const source = expectRecord(manifest.source, "source");
  const runId = expectNonEmptyString(manifest.runId, "runId");
  assertJsonValue(source.files);
  if (manifest.schemaVersion !== 4 || protocol.name !== "harness" || protocol.root !== "tasks" ||
    protocol.resultSchema !== "harness.result" || protocol.resultVersion !== 1 || protocol.layoutVersion !== 2 ||
    !Array.isArray(manifest.units) || source.revision !== lock.revision || source.source !== lock.source ||
    expectRecord(source.metadata, "source metadata").dataset !== expectRecord(lock.metadata, "dataset").dataset ||
    fingerprintConfig(source.files) !== fingerprintConfig(lock.files))
    throw new Error("Replay requires a Harness run with the same locked dataset files and revision");
  const bytes = await readFile(await checkedPath(root, "results.jsonl"), { signal });
  const indexDigest = digest(bytes);
  if (publication.schemaVersion !== 1 || publication.complete !== true || expectRecord(publication.files, "publication files")["results.jsonl"] !== indexDigest)
    throw new Error("Incomplete or modified source publication");
  const rows = bytes.toString("utf8").trimEnd().split("\n");
  if (rows.length !== manifest.units.length || rows.length !== publication.rows) throw new Error("Source index size mismatch");
  const attempts = new Map<string, SourceAttempt>();
  const inventories = new Map<string, string>();
  for (const [i, line] of rows.entries()) {
    const row = expectRecord(JSON.parse(line), "source row");
    const unit = expectRecord(manifest.units[i], "source unit");
    const unitId = expectNonEmptyString(row.unitId, "unitId");
    const name = expectNonEmptyString(unit.directory, "directory");
    const attemptId = row.attemptId === null ? "" : expectNonEmptyString(row.attemptId, "attemptId");
    const directory = attemptId ? evidencePath("tasks/" + name + "/attempts/" + attemptId) : "";
    if (row.schemaVersion !== 2 || unit.id !== unitId || attempts.has(unitId) || /[\\/]/u.test(name + attemptId) ||
      row.path !== (attemptId ? directory + "/result.json" : null)) throw new Error("Invalid source attempt for " + unitId);
    const { evidenceSha256 } = row;
    if (evidenceSha256 !== undefined && (typeof evidenceSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(evidenceSha256)))
      throw new Error("Invalid published evidence digest for " + unitId);
    attempts.set(unitId, { unitId, runId, attemptId, directory, ...(evidenceSha256 && { evidenceSha256 }) });
    if (attemptId) {
      const bytes = await readFile(await checkedPath(root, directory + "/files.json"), { signal });
      inventories.set(unitId, digest(bytes));
    }
  }
  const inventoryDigest = fingerprintConfig(Object.fromEntries(inventories));
  return { runId, indexDigest, attempts, inventories, inventoryDigest };
}

export async function readSourcePatch(source: { root: string; path: string; sha256: string }, unitId: string, signal: AbortSignal) {
  try {
    const bytes = await readFile(await checkedPath(source.root, source.path), { signal });
    if (digest(bytes) !== source.sha256)
      throw new EvaluatorError("TASK_DATA_INVALID", "Source patch checksum mismatch for " + unitId);
    return bytes;
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof EvaluatorError) throw cause;
    throw new EvaluatorError("TASK_DATA_INVALID", "Cannot read source patch for " + unitId + ": " + String(cause), {}, { cause });
  }
}

export async function patchEvidence(root: string, attempt: SourceAttempt, signal: AbortSignal, expectedInventory?: string) {
  const { directory, runId, unitId, attemptId } = attempt;
  if (!attemptId) throw new Error("No source attempt for " + unitId);
  const record = await document(root, directory + "/result.json", signal);
  assertAttemptRecord(record);
  const { key } = record;
  if (key.unitId !== unitId || key.runId !== runId || key.attemptId !== attemptId) throw new Error("Source attempt identity mismatch");
  const result = harnessResult(record);
  if (record.result && !result) throw new Error("Source result is not a Harness attempt");
  if (result) harnessCodec.validateAssessment?.(result, record.assessment, record);
  const bytes = await readFile(await checkedPath(root, directory + "/files.json"), { signal });
  if (expectedInventory && digest(bytes) !== expectedInventory) throw new Error("Source inventory changed for " + unitId);
  const files = expectRecord(JSON.parse(bytes.toString("utf8")), "source files");
  if (files.schemaVersion !== 3 || !Array.isArray(files.files)) throw new Error("Invalid source evidence inventory");
  if (attempt.evidenceSha256) {
    assertJsonValue(files);
    if (fingerprintConfig({ record, files }) !== attempt.evidenceSha256)
      throw new Error("Published source evidence mismatch for " + unitId);
  }
  const entries = files.files.map((v: unknown) => expectRecord(v, "evidence"));
  const matches = entries.filter(item => item.kind === "model-patch" && item.format === "diff");
  const entry = matches[0];
  if (!entry || matches.length !== 1 || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(entry.sha256))
    throw new Error("Missing or ambiguous model patch for " + unitId);
  const path = directory + "/" + expectNonEmptyString(entry.path, "patch path");
  // Reject corrupt input before allocating an image. Recheck when the attempt reads its bytes.
  const patch = await readSourcePatch({ root, path, sha256: entry.sha256 }, unitId, signal);
  if (entry.size !== patch.length) throw new Error("Invalid source patch size for " + unitId);
  // Older publications have no evidence digest. They need the original verdict's patch identity.
  const replay = result?.verdict ? expectRecord(expectRecord(result.verdict.details, "verdict details").replay, "source replay") : undefined;
  if (!replay && (record.executionStatus === "completed" || !attempt.evidenceSha256))
    throw new Error("Missing source verdict and published patch evidence for " + unitId);
  if (replay && (replay.sha256 !== entry.sha256 || (replay.size !== undefined && replay.size !== entry.size)))
    throw new Error("Source verdict does not match the model patch for " + unitId);
  const initialFiles = entries.filter(item => item.kind === "initial-score");
  if (initialFiles.length > 1) throw new Error("Ambiguous initial score for " + unitId);
  const initialFile = initialFiles[0];
  let initial: number | null = null;
  if (initialFile) {
    const score = await readFile(await checkedPath(root, directory + "/" + expectNonEmptyString(initialFile.path, "initial score")), { signal });
    const data = expectRecord(JSON.parse(score.toString("utf8")), "initial score");
    if (digest(score) !== initialFile.sha256 || initialFile.size !== score.length || data.sha256 !== entry.sha256 ||
        (replay?.initial !== undefined && replay.initial !== data.initial) ||
        (data.initial !== 0 && data.initial !== 1 && data.initial !== null)) throw new Error("Invalid initial score evidence");
    initial = data.initial;
  }
  const heads = replay?.heads === undefined ? undefined : expectRecord(replay.heads, "source patch HEADs");
  return { runId, attemptId, root, path, sha256: entry.sha256, initial,
    ...(heads && { heads: { beforeSolve: parseHead(heads.beforeSolve), atCapture: parseHead(heads.atCapture) } }) };
}

export function patchSource(base: HarnessBenchmark, root: string): HarnessBenchmark {
  let snapshot: Awaited<ReturnType<typeof inventory>> | undefined;
  const benchmark: HarnessBenchmark = {
    validateSourceOnCompletedResume: true,
    async resolveSource(previous, signal, activity) {
      const lock = await base.resolveSource(null, signal, activity);
      snapshot = await inventory(root, lock, signal);
      const { runId, indexDigest, inventoryDigest } = snapshot;
      const metadata = { ...expectRecord(lock.metadata, "source metadata"), replay: { runId, indexDigest, inventoryDigest } };
      assertJsonValue(metadata);
      const next = { ...lock, metadata };
      if (previous && fingerprintConfig(previous) !== fingerprintConfig(next)) throw new EvaluatorError("SOURCE_CHANGED", "Replay source changed");
      // Preserve the base source's snapshot identity for task preparation.
      lock.metadata = metadata;
      return lock;
    },
    async *enumerate(lock, signal, activity) {
      if (!snapshot) throw new Error("Unresolved replay source");
      for await (const unit of base.enumerate(lock, signal, activity)) {
        if (snapshot.attempts.has(unit.id)) yield unit;
      }
    },
    async prepare(unit, lock, signal, activity) {
      const attempt = snapshot?.attempts.get(unit.id);
      if (!attempt) throw new Error("Missing replay unit " + unit.id);
      const task = await base.prepare(unit, lock, signal, activity);
      try {
        return { ...task, replay: await patchEvidence(root, attempt, signal, snapshot?.inventories.get(unit.id)) };
      } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof EvaluatorError) throw cause;
        throw new EvaluatorError("TASK_DATA_INVALID", "Invalid replay evidence for " + unit.id + ": " + String(cause), {}, { cause });
      }
    },
    planRun: (refs, lock, signal, activity) => planBenchmarkRun(benchmark, refs, lock, signal,
      { version: "task-preparation-v1", source: "patch-replay" }, 1800, activity),
    verify: base.verify,
    ...(base.verifyPatch && { verifyPatch: base.verifyPatch }),
  };
  return benchmark;
}
