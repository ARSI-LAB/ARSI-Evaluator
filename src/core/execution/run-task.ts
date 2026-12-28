import { performance } from "node:perf_hooks";
import type { RunComponents } from "../contracts/components.js";
import type { JsonValue, SourceLock } from "../contracts/task.js";
import type { AttemptRecord, Phase } from "../contracts/result.js";
import { DEFAULT_UNIT_TIMEOUT_SECONDS } from "../policies/timeouts.js";
import type { DispatchEntry } from "../preparation/task-preparation.js";
import type { ProgressListener } from "../progress/progress.js";
import { EvaluatorError } from "../errors/evaluator-error.js";
import { executeAttempt } from "./attempt.js";

export type RunTaskOptions = {
  /** Remote dispatch can restrict evidence formats to those the coordinator accepts. */
  receiverSupportsInlineObservations?: boolean;
  requestBudget?: import("../artifacts/request-observations.js").RequestBudget;
  workspaceRoot?: string;
  pool?: import("./resource-pool.js").ResourcePool;
  timeoutSeconds?: number;
  protocolOptions?: Record<string, JsonValue>;
  cleanupTimeoutMs?: number;
  preparationConcurrency?: number;
  environmentTimeoutSeconds?: number;
  sensitiveValues?: readonly string[];
  onProgress?: ProgressListener;
};

export async function runTask(
  entry: DispatchEntry,
  components: RunComponents,
  source: SourceLock,
  signal: AbortSignal,
  options: RunTaskOptions = {},
): Promise<AttemptRecord> {

  const { job } = entry;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_UNIT_TIMEOUT_SECONDS;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 120_000;
  if (
    !Number.isFinite(timeoutSeconds) ||
    timeoutSeconds <= 0 ||
    !Number.isFinite(cleanupTimeoutMs) ||
    cleanupTimeoutMs <= 0
  )
    throw new TypeError("Invalid task time budget");
  const key = { runId: job.runId, unitId: job.unitId, attemptId: job.attemptId };
  const progress = (phase: Phase, message: string) =>
    options.onProgress?.({ phase, message, unitId: job.unitId, attemptId: job.attemptId });
  const startedAt = new Date().toISOString();
  const started = performance.now();
  progress("store", "Allocating attempt output");
  const paths = await components.store.allocate(key).catch(cause => {
    throw new EvaluatorError("STORE_WRITE_FAILED", "Cannot allocate attempt output", {}, { cause });
  });
  const { record, files } = await executeAttempt(entry, components, paths, source, signal,
    { ...options, timeoutSeconds, cleanupTimeoutMs, started, startedAt });
  progress("store", "Saving attempt result");
  await components.store.commit(record, files).catch(cause => {
    throw new EvaluatorError("STORE_WRITE_FAILED", "Cannot persist attempt result", {}, { cause });
  });
  return record;
}
