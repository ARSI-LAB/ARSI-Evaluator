import { unitId } from "./task-preparation.js";
import type { RunComponents } from "../contracts/components.js";
import type { UnitJob } from "../contracts/scheduler.js";
import type { SourceLock } from "../contracts/task.js";
import type { AttemptRecord, PreparationRound } from "../contracts/result.js";
import type { EffectiveConfig } from "../contracts/config.js";
import type { ProgressListener } from "../progress/progress.js";
import { createUnitPreparer } from "./materialize-task.js";
import type { PreparationPipeline, ScheduledPreparation } from "../contracts/preparation.js";
import { classifyError } from "../errors/classify.js";
import { progressOperation } from "../progress/progress-operation.js";
import { onDemand, type DispatchEntry } from "./task-preparation.js";

type PreparationDispatch =
  | { failed: true }
  | { failed: false; planningRecords: AttemptRecord[]; entries: DispatchEntry[]; pipeline?: never }
  | { failed: false; planningRecords: AttemptRecord[]; entries: AsyncIterable<DispatchEntry>; pipeline: PreparationPipeline };

function pipelineEntries(pipeline: PreparationPipeline, jobs: UnitJob[]): AsyncIterable<DispatchEntry> {
  const producer = pipeline.units[Symbol.asyncIterator]();
  const pending = new Map(jobs.map(job => [job.unitId, job]));
  // Delegate return() directly so cancellation is not queued behind a pending next().
  return { [Symbol.asyncIterator]: () => ({
    async next() {
      const item = await producer.next();
      if (item.done) return { done: true, value: undefined };
      const { unit: task, failure, timing } = item.value;
      const job = pending.get(unitId(task));
      const readyAt = timing.finishedAt;
      if (!job || !readyAt) throw new Error("Ready task differs from locked task plan");
      pending.delete(job.unitId);
      const preparation = failure ? { state: "failed" as const, failure } : {
        state: "ready" as const, unit: task,
        readiness: { roundId: pipeline.roundId, readyAt, queueDurationMs: Math.max(0, Date.now() - Date.parse(readyAt)) },
      };
      return { done: false, value: { job, preparation } };
    },
    async return() { await producer.return?.(); return { done: true, value: undefined }; },
  }) };
}

/** Prepares selected tasks and preserves per-task failures for coordinator recovery. */
export async function prepareDispatch(
  components: RunComponents, jobs: UnitJob[], source: SourceLock, signal: AbortSignal,
  options: { run: EffectiveConfig["run"]; previous: PreparationRound[]; sensitiveValues: readonly string[];
    onProgress: ProgressListener; savePreparationFailure(job: UnitJob, error: unknown): Promise<AttemptRecord> },
): Promise<PreparationDispatch> {
  const planRun = components.benchmark.planRun?.bind(components.benchmark);
  if (!planRun) return { failed: false, planningRecords: [], entries: jobs.map(onDemand) };
  const { run, sensitiveValues, savePreparationFailure, onProgress } = options;
  const planningRecords: AttemptRecord[] = [];
  const plan = await progressOperation(onProgress, {
    phase: "prepare", message: "Planning task environments; the scheduler will arrange preparation and dispatch",
  }, signal, activity => planRun(jobs.map(job => job.ref), source, signal, activity));
  const byId = new Map(jobs.map(job => [job.unitId, job]));
  const initialFailures = plan.preparationFailures ?? [];
  const plannedIds = [...plan.units.map(task => unitId(task)), ...initialFailures.map(item => item.unitId)];
  const failedIds = new Set(initialFailures.map(item => item.unitId));
  const dispatchJobs = jobs.filter(job => !failedIds.has(job.unitId));
  if (plannedIds.length !== jobs.length || new Set(plannedIds).size !== jobs.length || plannedIds.some(id => !byId.has(id)) ||
      plan.units.some((task, index) => unitId(task) !== dispatchJobs[index]?.unitId))
    throw new TypeError("Benchmark run plan differs from locked task selection");
  for (const item of initialFailures) {
    const job = byId.get(item.unitId);
    if (!job) throw new TypeError("Unknown failed task in benchmark plan");
    planningRecords.push(await savePreparationFailure(job, item.failure));
    if (run.onError !== "continue") return { failed: true };
  }

  let scheduled: ScheduledPreparation;
  try {
    if (!components.scheduler.prepareUnits) throw new Error("Scheduler must implement prepareUnits() for benchmark.planRun()");
    scheduled = await components.scheduler.prepareUnits(dispatchJobs, plan, {
      previous: options.previous, ...(run.preparation ? { settings: run.preparation } : {}),
      ...(run.onError ? { onError: run.onError } : {}), sensitiveValues, onProgress, store: components.store,
      prepareUnit: createUnitPreparer(components, { sensitiveValues, onProgress }),
    }, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const failure = classifyError(error, { phase: "prepare", component: "environment", secrets: sensitiveValues });
    // The round records a barrier timeout; only started attempts that were not ready get a task failure.
    const round = failure.code === "ENV_PREPARATION_TIMEOUT"
      ? (await components.store.snapshot()).run.preparationRounds?.at(-1) : undefined;
    const taskFailures = round?.units ? new Map(round.units.filter(task => task.startedAt !== null && task.status !== "ready")
      .map(task => [task.unitId, task.failure ?? failure])) : undefined;
    for (const job of dispatchJobs) {
      if (taskFailures && !taskFailures.has(job.unitId)) continue;
      await savePreparationFailure(job, taskFailures?.get(job.unitId) ?? failure);
    }
    return { failed: true };
  }
  if (scheduled.pipeline) return {
    planningRecords, entries: pipelineEntries(scheduled.pipeline, dispatchJobs), pipeline: scheduled.pipeline, failed: false,
  };

  for (const item of plan.preparationFailures ?? []) {
    if (failedIds.has(item.unitId)) continue;
    const job = byId.get(item.unitId);
    if (!job) throw new TypeError("Unknown failed task in scheduled preparation");
    planningRecords.push(await savePreparationFailure(job, item.failure));
    failedIds.add(item.unitId);
  }
  const prepared = new Map(scheduled.units.map(task => [unitId(task), task]));
  const readyJobs = dispatchJobs.filter(job => !failedIds.has(job.unitId));
  if (prepared.size !== scheduled.units.length || prepared.size !== readyJobs.length)
    throw new TypeError("Batch preparation differs from locked task plan");
  // Ray returns descriptions to the coordinator. The ready receipts stay on the workers.
  const state = components.scheduler.executionLocation === "remote" ? "described" : "ready";
  const entries = readyJobs.map((job): DispatchEntry => {
    const task = prepared.get(job.unitId);
    if (!task) throw new TypeError("Batch preparation differs from locked task plan");
    return { job, preparation: { state, unit: task } };
  });
  onProgress({ phase: "prepare", message: "Batch environment preparation completed; starting rolling dispatch" });
  return { planningRecords, entries, failed: false };
}
