import { acknowledgedRecoveries, hasPendingResources, recoverOnNode, recoveryKey } from "../resources/recovery.js";
import { unitId } from "../preparation/task-preparation.js";
import type { RetryControlService, RetryController, RetryRequest, RetryAdmission } from "../contracts/retry-control.js";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { RunComponents } from "../contracts/components.js";
import { runtimeSelection, runtimeBinding } from "../policies/service-bindings.js";
import { type ExecutionConfig } from "../contracts/config.js";
import type { AttemptKey, AttemptRecord, ResultSnapshot, RunManifest } from "../contracts/result.js";
import type { UnitExecutor, UnitJob } from "../contracts/scheduler.js";
import { fingerprintConfig, fingerprintResumeConfig, hasRunFormat } from "../results/run-manifest.js";
import { runTask } from "./run-task.js";
import { RequestBudget } from "../artifacts/request-observations.js";
import { createUnitPreparer } from "../preparation/materialize-task.js";
import { preparationConcurrency } from "../preparation/preparation-timeout.js";
import type { PreparationPipeline } from "../contracts/preparation.js";
import { prepareDispatch } from "../preparation/prepare-dispatch.js";
import { onDemand, type DispatchEntry, type UnitPreparation } from "../preparation/task-preparation.js";

import { resolveRunStatus } from "../results/unit-result-resolver.js";
import { TaskQueue } from "./task-queue.js";
import { isManualRetryEligible } from "../recovery/manual-retry.js";
import { assertResumePluginVersions, planResume } from "../recovery/resume.js";
import { ResumeError } from "../recovery/resume-error.js";
import { enumerateSelectedUnits } from "../selection/task-selection.js";
import { assertResumeRuntimeProvenance, resolveRuntimeProvenance } from "../results/runtime-provenance.js";
import type { ProgressListener } from "../progress/progress.js";
import { progressOperation } from "../progress/progress-operation.js";
import type { SourceLock } from "../contracts/task.js";
import { attemptStatus, attemptTimeoutKind, evaluationScore, hasUnconfirmedCleanup, isEvaluationComplete } from "../results/evaluation-outcome.js";
import { formatError, redactDiagnostic } from "../errors/diagnostics.js";
import { classifyError, failureMessage } from "../errors/classify.js";
import { ResourcePool } from "./resource-pool.js";
import { validateDomainRecord } from "../results/codec.js";
import { planLayout } from "../results/layout.js";
import { requiresDispatchStop } from "../policies/error-policy.js";
import { EvaluatorError } from "../errors/evaluator-error.js";

export type EngineExecutionInput = {
  components: RunComponents;
  config: ExecutionConfig;
  signal: AbortSignal;
  resumeDirectory?: string;
  onProgress?: ProgressListener;
  runId?: string;
  retryUnitIds?: string[];
  retryRequestId?: string;
};

function warnRetryControl(input: EngineExecutionInput, error: unknown): void {
  input.onProgress?.({ phase: "retry", warning: true,
    message: `Manual retry control failed; evaluation continues. ${redactDiagnostic(formatError(error), Object.values(input.config.auths).map(auth => auth.value))}` });
}

async function admitRetryRequests(
  requests: RetryRequest[],
  store: RunComponents["store"],
  originals: ReadonlyMap<string, UnitJob>,
  queue: TaskQueue,
): Promise<RetryAdmission> {
  const reservations: RetryAdmission[] = [];
  try {
    const records = (await store.snapshot()).records;
    for (const request of requests) {
      for (const record of records.filter(item => isManualRetryEligible(item) && (!request.unitIds.length || request.unitIds.includes(item.key.unitId)))) {
        const original = originals.get(record.key.unitId);
        const reservation = original ? queue.reserve(onDemand({ ...original, attemptId: randomUUID() }), record.key.attemptId) : undefined;
        if (reservation) {
          reservations.push(reservation);
          request.bindings = { ...request.bindings, [record.key.unitId]: record.key.attemptId };
        }
      }
      request.status = Object.keys(request.bindings).length ? "accepted" : "rejected";
      request.message = request.status === "rejected" ? "No eligible idle network failures" : "Admitted by coordinator";
    }
    return {
      commit: () => {
        for (const item of reservations) item.commit();
      },
      release: () => {
        for (const item of reservations) item.release();
      },
    };
  } catch (error) {
    for (const item of reservations) item.release();
    throw error;
  }
}

async function prepareRetryTask(
  job: UnitJob,
  { components, source, signal, run, sensitiveValues, onProgress }: {
    components: RunComponents;
    source: SourceLock;
    signal: AbortSignal;
    run: ExecutionConfig["experiment"]["run"];
    sensitiveValues: readonly string[];
    onProgress: ProgressListener;
  },
): Promise<UnitPreparation> {
  if (!components.benchmark.planRun) return { state: "on-demand" };
  const planRun = components.benchmark.planRun.bind(components.benchmark);
  const plan = await progressOperation(onProgress, {
    phase: "prepare", message: "Replanning task environments", unitId: job.unitId, attemptId: job.attemptId,
  }, signal, activity => planRun([job.ref], source, signal, activity));
  const rejected = plan.preparationFailures?.find(item => item.unitId === job.unitId);
  if (rejected) return { state: "failed", failure: rejected.failure };
  try {
    const history = (await components.store.snapshot()).run.preparationRounds ?? [];
    if (!components.scheduler.prepareUnits) throw new Error("Scheduler must implement prepareUnits() for planned retries");
    const prepared = await components.scheduler.prepareUnits([job], plan, {
      previous: history,
      settings: { mode: "batch", concurrency: 1,
        ...(run.preparation?.environmentTimeoutSeconds === undefined ? {} : { environmentTimeoutSeconds: run.preparation.environmentTimeoutSeconds }),
        ...(run.preparation?.roundTimeoutSeconds === undefined ? {} : { roundTimeoutSeconds: run.preparation.roundTimeoutSeconds }) },
      sensitiveValues, onProgress, store: components.store,
      prepareUnit: createUnitPreparer(components, { sensitiveValues, onProgress }),
    }, signal);
    if (prepared.pipeline) {
      prepared.pipeline.cancel(new Error("Retry preparation requires a batch barrier"));
      await prepared.pipeline.completion;
      throw new Error("Scheduler returned streaming preparation for a batch retry");
    }
    const failure = plan.preparationFailures?.find(item => item.unitId === job.unitId)?.failure;
    if (failure) return { state: "failed", failure };
    const task = prepared.units[0];
    if (prepared.units.length !== 1 || !task || unitId(task) !== job.unitId)
      throw new TypeError("Retry preparation differs from locked task plan");
    return { state: components.scheduler.executionLocation === "remote" ? "described" : "ready", unit: task };
  } catch (error) {
    return { state: "failed", failure: classifyError(error, { phase: "prepare", component: "environment", secrets: sensitiveValues }) };
  }
}

export async function executeEngine({
  components,
  config,
  signal,
  resumeDirectory,
  onProgress,
  retryUnitIds,
  retryRequestId,
  runId,
}: EngineExecutionInput, retryControl: RetryControlService, loadIdentity: () => Promise<import("../contracts/result.js").RunIdentity>): Promise<ResultSnapshot> {
  let control: RetryController | undefined;
  components.benchmark.validateRun?.(structuredClone(config.experiment));
  const progress = (phase: string, message: string) => onProgress?.({ phase, message });
  const started = performance.now();
  if (typeof components.scheduler.executeReady !== "function") throw new TypeError("Scheduler must implement executeReady() for dynamic attempt admission");
  const scopes = components.protocol.resources ?? [];
  if (scopes.length && components.scheduler.executionLocation === "remote")
    throw new TypeError("This scheduler cannot retain shared resources between attempts");
  const batchPreparation = components.benchmark.planRun !== undefined;
  const preparationKind = batchPreparation ? "planned" : "on-demand";
  const preparation = config.experiment.run.preparation;
  const streaming = preparation?.mode === "pipeline";
  if (streaming && (!batchPreparation || components.scheduler.executionLocation === "remote"))
    throw new Error("Pipeline preparation requires benchmark.planRun() and a local scheduler supporting executeReady()");
  signal.throwIfAborted();
  if (resumeDirectory !== undefined) progress("resume", `Opening and validating ${resumeDirectory}`);
  const previous = resumeDirectory === undefined ? null : await components.store.open(resumeDirectory);
  if (previous && !hasRunFormat(previous)) throw new ResumeError("STORE_RECORD_INVALID", "Unsupported run format");
  if (previous && fingerprintConfig(previous.protocol) !== fingerprintConfig(components.protocolIdentity))
    throw new ResumeError("SOURCE_CHANGED", "Protocol, result schema, layout, resources, recovery or subject changed");
  if (previous && previous.preparationKind !== preparationKind)
    throw new ResumeError("SOURCE_CHANGED", "Preparation kind differs from the locked run");
  const sourceWasLocked = Boolean(previous?.source);
  const previousAttempts = previous ? await components.store.listAttempts() : [];
  for (const item of previousAttempts) if (item.record) validateDomainRecord(item.record, components.protocolIdentity, components.protocol.codec);
  const remote = components.scheduler.executionLocation === "remote";
  const acknowledged = acknowledgedRecoveries(previous, remote);
  const unresolved = new Set<AttemptKey>();
  for (const { key, record } of previousAttempts) {
    const proof = acknowledged.get(recoveryKey(key));
    if (proof) {
      if (!remote && await hasPendingResources(proof)) unresolved.add(key);
    } else if (record ? hasUnconfirmedCleanup(record) : remote) unresolved.add(key);
  }
  const resume = previous ? planResume(previous, previousAttempts, fingerprintResumeConfig(config.persisted)) : null;
  const service = runtimeSelection(config.experiment)?.service;
  const solverModel = service && config.experiment.services[service];
  const bound = solverModel && solverModel.nativeAuth ? { model: solverModel, auth: undefined } : service ? runtimeBinding(config) : undefined;
  const runtimeProvenance = await resolveRuntimeProvenance(components.executor, signal, bound?.auth ? [bound.auth.value] : [], previous?.runtimeProvenance);
  if (components.scheduler.executionLocation === "remote" && runtimeProvenance?.runtimeReproducibility === "limited")
    throw new TypeError("Distributed execution requires locked dependencies or a portable artifact");
  if (previous) assertResumeRuntimeProvenance(previous.runtimeProvenance, runtimeProvenance);
  const elapsed = () =>
    previous ? Math.max(0, Date.now() - Date.parse(previous.startedAt)) : performance.now() - started;
  if (previous) {
    if (!Number.isFinite(Date.parse(previous.startedAt)))
      throw new ResumeError("STORE_RECORD_INVALID", "Invalid original run start time");
    assertResumePluginVersions(previous.pluginVersions, components.pluginVersions);
    if (previous.source !== null && (retryUnitIds ?? resume!.restartUnitIds).length === 0 && unresolved.size === 0) {
      if (components.benchmark.validateSourceOnCompletedResume && previous.source) {
        const lockedSource = previous.source;
        const current = await progressOperation(onProgress, { phase: "source", message: `Validating locked source ${lockedSource.source}` }, signal,
          activity => components.benchmark.resolveSource(lockedSource, signal, activity));
        if (fingerprintConfig(current) !== fingerprintConfig(previous.source))
          throw new ResumeError("SOURCE_CHANGED", "Resume source differs from the locked source");
      }
      const snapshot = await components.store.snapshot();
      const status = resolveRunStatus(snapshot);
      if (snapshot.run.status !== status)
        await components.store.updateRun({ status, finishedAt: new Date().toISOString(), durationMs: elapsed() });
      return await components.store.snapshot();
    }
  }
  const experiment = config.experiment;
  const configSummary = JSON.parse(
    JSON.stringify(
      {
        ...(bound ? { model: bound.model.name,
        api: bound.model.api,
        ...(bound.model.reasoningEffort === undefined ? {} : { reasoningEffort: bound.model.reasoningEffort }),
        provider: bound.model.provider } : {}),
        hardware: experiment.hardware ?? "npu",
        benchmark: experiment.benchmark.name,
        environment: experiment.environment.name,
        protocol: experiment.protocol,
        executor: runtimeSelection(experiment)?.name,
        scheduler: experiment.scheduler.name,
        metrics: experiment.metrics.map(metric => metric.name),
        reporter: experiment.reporter.name,
        run: experiment.run,
        evaluation: components.protocol.comparisonSettings?.(experiment),
      },
      (_key, value: unknown) =>
        typeof value === "string" && bound?.auth?.value ? value.replaceAll(bound.auth.value, "[redacted]") : value,
    ),
  );
  const manifest: RunManifest = previous ?? {
    schemaVersion: 4,
    protocol: components.protocolIdentity,
    preparationKind,
    runId: runId ?? randomUUID(),
    source: null,
    units: [],
    configFingerprint: fingerprintResumeConfig(config.persisted),
    pluginVersions: components.pluginVersions,
    configSummary,
    identity: await loadIdentity(),
    ...(runtimeProvenance === undefined ? {} : { runtimeProvenance }),
    ...(components.runtimeReference && experiment.runtimeSlot ? { executorRuntime: { slot: experiment.runtimeSlot, name: runtimeSelection(experiment)!.name, ...components.runtimeReference } } : {}),
    ...(components.pluginRuntime ? { pluginRuntime: structuredClone(components.pluginRuntime) } : {}),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    status: "running",
  };
  progress("store", `Initializing run ${manifest.runId}; output=${config.experiment.output.directory}`);
  if (!previous) await components.store.create(config.experiment.output.directory, manifest, config.persisted);
  if (components.store.controlDirectory && components.retainRuntime)
    await components.retainRuntime(components.store.controlDirectory, signal);
  if (retryRequestId && components.store.controlDirectory) {
    await retryControl.claim(components.store.controlDirectory, retryRequestId, async () => {
      const bindings: Record<string, string> = {};
      for (const record of (await components.store.snapshot()).records.filter(isManualRetryEligible))
        if (!retryUnitIds || retryUnitIds.includes(record.key.unitId)) bindings[record.key.unitId] = record.key.attemptId;
      return bindings;
    });
  }
  const warnControl = (error: unknown) => warnRetryControl({ components, config, signal, ...(onProgress ? { onProgress } : {}) }, error);
  if (manifest.protocol.recovery !== "single-run" && components.store.controlDirectory) {
    try { control = await retryControl.start(components.store.controlDirectory, warnControl); }
    catch (error) { warnControl(error); }
  }
  let source: SourceLock;
  let selected;
  try {
    source = await progressOperation(onProgress, { phase: "source", message: `Preparing dataset ${config.experiment.benchmark.name} (checking the cache and downloading as needed)` }, signal,
      activity => components.benchmark.resolveSource(previous?.source ?? null, signal, activity));
    if (previous?.source && fingerprintConfig(source) !== fingerprintConfig(previous.source))
      throw new ResumeError("SOURCE_CHANGED", "Resume source differs from the locked source");
    const selection = await progressOperation(onProgress, { phase: "enumerate", message: `Reading tasks from ${source.source} revision=${source.revision}` }, signal,
      activity => enumerateSelectedUnits(components.benchmark, source, config.experiment.run, signal, activity));
    selected = selection.selected;
    if (previous?.source && fingerprintConfig(selected.map(ref => ref.id)) !== fingerprintConfig(previous.units.map(unit => unit.id)))
      throw new ResumeError("SOURCE_CHANGED", "Resume source enumeration differs from the locked task selection");
    if (!manifest.source) {
      const units = planLayout(components.protocol, selected);
      const requestedMetrics = [...(components.protocol.metricFiles ?? [])];
      await components.store.updateRun({ source, units, requestedMetrics, failure: null });
      Object.assign(manifest, { source, units, requestedMetrics });

    } else await components.store.updateRun({ failure: null });
  } catch (error) {
    const failure = classifyError(error, { phase: "prepare", component: "source", secrets: Object.values(config.auths).map(auth => auth.value) });
    failure.details.logPath = "manifest.json";
    onProgress?.({ phase: "source", error: true, failure, message: failureMessage(failure) });
    await components.store.updateRun({ status: signal.aborted ? "cancelled" : "error", finishedAt: new Date().toISOString(),
      durationMs: elapsed(), failure, initializationFailures: [...(previous?.initializationFailures ?? []), failure] });
    if (error instanceof ResumeError || failure.code !== "NETWORK_FAILURE") throw error;
    return await components.store.snapshot();
  }
  const current = previous ? (await components.store.snapshot()).records : [];
  const eligible = new Map(current.filter(isManualRetryEligible).map(record => [record.key.unitId, record.key.attemptId]));
  if (retryUnitIds?.some(id => !eligible.has(id))) throw new Error("Retry selection contains a task without a current network failure");
  const restart = retryUnitIds ? new Set(retryUnitIds) : sourceWasLocked ? new Set(resume!.restartUnitIds) : null;
  const originals = new Map<string, UnitJob>(selected.map((ref, i) => [ref.id, {
    unit: manifest.units[i]!,
    runId: manifest.runId, unitId: ref.id, attemptId: randomUUID(), ref, configFingerprint: manifest.configFingerprint,
  }]));
  const jobs = [...originals.values()].filter(job => restart === null || restart.has(job.unitId));
  const unitNumbers = new Map(selected.map((ref, index) => [ref.id, index + 1]));
  const preparedUnitIds = new Set<string>();
  const completedUnitIds = new Set(current.map(record => record.key.unitId));
  for (const job of jobs) completedUnitIds.delete(job.unitId);
  const taskProgress: ProgressListener = event => {
    const unitNumber = event.unitId === undefined ? undefined : unitNumbers.get(event.unitId);
    if (event.unitId && event.live?.status === "started") completedUnitIds.delete(event.unitId);
    if (event.unitId && event.live?.status === "completed" && event.live.preparation) preparedUnitIds.add(event.unitId);
    onProgress?.({ ...event, summary: { total: selected.length, prepared: preparedUnitIds.size, completed: completedUnitIds.size },
      ...(unitNumber === undefined ? {} : { unitNumber, unitTotal: selected.length }) });
  };
  const sensitiveValues = [...Object.values(config.auths).map(auth => auth.value)];
  const savePreparationFailure = async (job: UnitJob, error: unknown) => {
    const message = redactDiagnostic(formatError(error), sensitiveValues);
    const failure = classifyError(error, { phase: "prepare", component: "environment", fallbackCode: "ENV_PREPARATION_FAILED", secrets: sensitiveValues });
    const record = await runTask({ job, preparation: { state: "failed", failure } },
      components, source, signal, { sensitiveValues, onProgress: taskProgress });
    taskProgress({ phase: "prepare", unitId: job.unitId, attemptId: job.attemptId, error: true,
      ...(record.errors[0] ? { failure: record.errors[0] } : {}), message: `Environment preparation failed; task is invalid: ${message}` });
    return record;
  };
  let pipeline: PreparationPipeline | undefined;
  let taskQueue: TaskQueue | undefined;
  const requestBudget = new RequestBudget();
  const pool = new ResourcePool(scopes, signal, (config.experiment.run.cleanupTimeoutSeconds ?? 120) * 1000);
  let poolClosing = false;
  let releaseImages: (() => Promise<void>) | undefined;
  try {
    if (components.scheduler.executionLocation !== "remote") releaseImages = await components.environment.acquireImageLease?.(signal);
    if (previous) await components.store.updateRun({ status: "running", finishedAt: null });
    progress("scheduler", `Setting up scheduler ${config.experiment.scheduler.name}`);
    // A task-level failure aborts this controller (run.onError=abort), cancelling
    // in-flight attempts through the scheduler's own abort handling while the
    // user-facing signal stays untouched so the run finalizes as "error".
    const runController = new AbortController();
    const schedulerSignal = AbortSignal.any([signal, runController.signal]);
    await components.scheduler.setup?.(
      {
        // Preserve the original manifest, but dispatch this session with the current code/runtime.
        run: { ...manifest, pluginVersions: components.pluginVersions,
          ...(runtimeProvenance === undefined ? {} : { runtimeProvenance }), status: "running", finishedAt: null },
        safeConfig: structuredClone(config.persisted),
        store: components.store,
        log: message => progress("execute", message),
        ...(onProgress ? { onProgress: taskProgress } : {}),
      },
      schedulerSignal,
    );
    components.scheduler.validateCapacity?.(jobs.length);
    if (restart) {
      progress("recover", "Recovering interrupted environments");
      const keys = previousAttempts.filter(({ key }) => unresolved.has(key) ||
        (!remote && restart.has(key.unitId) && !acknowledged.has(recoveryKey(key)))).map(item => item.key);
      const history = previous?.resourceRecoveries ?? [];
      let local: Awaited<ReturnType<typeof recoverOnNode>> | undefined;
      try {
        if (!remote) local = await recoverOnNode(keys, components, signal, unresolved, config.experiment.environment.name);
        const proofs = local?.proofs ?? await components.scheduler.recoverAttempts?.(keys, signal, originals) ?? [];
        const confirmed = new Set(proofs.filter(p => !remote || (p.nodeId && p.hostname && p.providers.length)).map(p => recoveryKey(p.key)));
        if (keys.some(key => !confirmed.has(recoveryKey(key))))
          throw new EvaluatorError("CLEANUP_FAILED", "Incomplete recovery acknowledgement");
        if (keys.length) await components.store.updateRun({ resourceRecoveries: [...history,
          { at: new Date().toISOString(), attempts: keys, status: "confirmed", proofs }] });
      } catch (error) {
        if (keys.length) await components.store.updateRun({ resourceRecoveries: [...history,
          { at: new Date().toISOString(), attempts: keys, status: "unconfirmed" }] });
        throw error;
      }
      await local?.retire();
      if (jobs.length === 0) {
        // Keep the original attempt's cleanup observation for audit; never solve
        // an already scored task merely to clear its housekeeping diagnosis.
        await components.store.updateRun({ status: "error", finishedAt: new Date().toISOString(), durationMs: elapsed() });
        return await components.store.snapshot();
      }
    }
    const dispatch = await prepareDispatch(components, jobs, source, schedulerSignal, {
      run: config.experiment.run, previous: previous?.preparationRounds ?? [], sensitiveValues,
      onProgress: taskProgress, savePreparationFailure,
    });
    if (dispatch.failed) {
      await components.store.updateRun({ status: "error", finishedAt: new Date().toISOString(), durationMs: elapsed() });
      return await components.store.snapshot();
    }
    pipeline = dispatch.pipeline;
    const retry = new TaskQueue(async () => { await control?.stopAccepting(); return true; });
    const policy = manifest.protocol.recovery === "single-run" ? undefined : components.protocol.networkRetry;
    const maxRetries = policy?.maxRetries ?? 0;
    const retryCounts = new Map<string, number>();
    const eligibleForRetry = (record: AttemptRecord) => !!policy && isManualRetryEligible(record) &&
      policy.eligible(structuredClone(record));
    for (const attempt of previousAttempts) {
      if (attempt.record && eligibleForRetry(attempt.record))
        retryCounts.set(attempt.key.unitId, (retryCounts.get(attempt.key.unitId) ?? 0) + 1);
    }
    const canRetry = (record: AttemptRecord) => !schedulerSignal.aborted &&
      (retryCounts.get(record.key.unitId) ?? 0) < maxRetries && eligibleForRetry(record);
    taskQueue = retry;
    const cancelQueue = () => retry.close();
    schedulerSignal.addEventListener("abort", cancelQueue, { once: true });
    progress(
      "execute",
      `Starting evaluation of ${jobs.length} units; executor=${runtimeSelection(config.experiment)?.name ?? "none"}; environment=${config.experiment.environment.name}`,
    );
    // The public scheduler passes UnitJob back to the executor. Keep preparation private and keyed by attempt.
    const dispatched = new Map<string, DispatchEntry>();
    const executor: UnitExecutor = async (job, taskSignal) => {
      const entry = dispatched.get(job.attemptId);
      if (!entry || entry.job.unitId !== job.unitId || entry.job.runId !== job.runId)
        throw new TypeError("Scheduler executor received an unknown attempt");
      dispatched.delete(job.attemptId);
      const record = await runTask(entry, components, source, taskSignal, {
        pool,
        requestBudget,
        preparationConcurrency: preparationConcurrency(
          Number(config.experiment.scheduler.config.concurrency ?? 1), selected.length),
        ...(config.experiment.run.preparation?.environmentTimeoutSeconds === undefined ? {} : { environmentTimeoutSeconds: config.experiment.run.preparation.environmentTimeoutSeconds }),
        timeoutSeconds: config.experiment.run.timeoutSeconds,
        cleanupTimeoutMs: (config.experiment.run.cleanupTimeoutSeconds ?? 120) * 1000,
        ...(config.experiment.protocolOptions && { protocolOptions: structuredClone(config.experiment.protocolOptions) }),
        sensitiveValues, onProgress: taskProgress,
      });
      // Abort before returning to a scheduler that may immediately refill a slot.
      if ((!isEvaluationComplete(record) && config.experiment.run.onError !== "continue" && !canRetry(record)) || requiresDispatchStop(record) || hasUnconfirmedCleanup(record) ||
        record.errors.some(error => error.code === "ENV_PREPARED_IMAGE_LOST"))
        runController.abort(new Error(`Task ${job.unitId} failed; stopping queued dispatch`));
      return record;
    };
    // Initial readiness, automatic recovery and manual reruns share slots.
    if (dispatch.pipeline) retry.setInitialSource(dispatch.entries);
    else {
      for (const entry of dispatch.entries)
        retry.add(entry, retryUnitIds ? eligible.get(entry.job.unitId) : undefined);
      retry.initialComplete();
    }
    try {
      await control?.setAdmission(requests => admitRetryRequests(requests, components.store, originals, retry));
    } catch (error) {
      warnControl(error);
    }
    const recoveryPreparation = new AbortController();
    const recoverySignal = AbortSignal.any([schedulerSignal, recoveryPreparation.signal]);
    const recoveryProducer = (async function* () {
      for await (const { job, preparation, expectedFailure: expected } of retry) {
        if (expected) {
          const current = components.store.currentUnitResult ? await components.store.currentUnitResult(job.unitId)
            : (await components.store.snapshot()).records.find(record => record.key.unitId === job.unitId);
          if (!current || current.key.attemptId !== expected || !isManualRetryEligible(current)) { retry.discard(job); continue; }
        }
        if (preparation.state === "on-demand" && originals.get(job.unitId)?.attemptId !== job.attemptId) {
          const prepared = await prepareRetryTask(job, {
            components, source, signal: recoverySignal, run: config.experiment.run, sensitiveValues, onProgress: taskProgress,
          });
          yield { job, preparation: prepared };
        } else yield { job, preparation };
      }
    })();
    const dynamicJobs: AsyncIterable<UnitJob> = { [Symbol.asyncIterator]: () => ({
      async next() {
        const next = await recoveryProducer.next();
        if (next.done) return { done: true, value: undefined };
        const entry = next.value;
        const { job, preparation } = entry;
        dispatched.set(job.attemptId, entry);
        // Remote schedulers route a preparation failure back to the coordinator's executor.
        return { done: false, value: preparation.state === "failed" ? { ...job, preparationFailure: preparation.failure } : job };
      },
      async return() {
        retry.close(); recoveryPreparation.abort(new DOMException("Dispatch closed", "AbortError")); pipeline?.cancel();
        await recoveryProducer.return(undefined);
        return { done: true, value: undefined };
      },
    }) };
    const scheduled = components.scheduler.executeReady(dynamicJobs, executor, schedulerSignal);
    const records = (async function* () { yield* dispatch.planningRecords; yield* scheduled; })();
    for await (const record of records) {
      dispatched.delete(record.key.attemptId);
      retry.complete(record);
      const original = originals.get(record.key.unitId);
      // Enqueue synchronously with complete(), before the queue can close or a
      // manual retry can reserve the same task. The failed attempt is persisted.
      const automaticRetry = canRetry(record) && original !== undefined &&
        retry.add(onDemand({ ...original, attemptId: randomUUID() }), record.key.attemptId);
      if (automaticRetry) retryCounts.set(record.key.unitId, (retryCounts.get(record.key.unitId) ?? 0) + 1);
      else completedUnitIds.add(record.key.unitId);
      for (const error of record.errors)
        taskProgress({
          phase: error.phase,
          unitId: record.key.unitId,
          attemptId: record.key.attemptId,
          error: !isEvaluationComplete(record),
          failure: error,
          message: failureMessage(error),
        });
      if (automaticRetry) {
        taskProgress({ phase: "retry", unitId: record.key.unitId, attemptId: record.key.attemptId, warning: true,
          message: (policy?.message ?? "Restarting evaluation unit.") + " (" + retryCounts.get(record.key.unitId) + "/" + maxRetries + " automatic retries)" });
        continue;
      }
      taskProgress({
        phase: "unit",
        unitId: record.key.unitId,
        attemptId: record.key.attemptId,
        message: `Finished: ${attemptStatus(record)}${attemptTimeoutKind(record) ? ` (${attemptTimeoutKind(record)})` : ""}; score=${evaluationScore(record) ?? "none"}; progress ${completedUnitIds.size}/${selected.length}`,
      });
      if ((!isEvaluationComplete(record) && config.experiment.run.onError !== "continue") || requiresDispatchStop(record) || hasUnconfirmedCleanup(record)) {
        taskProgress({
          phase: "unit",
          unitId: record.key.unitId,
          attemptId: record.key.attemptId,
          error: true,
          message: manifest.protocol.recovery === "single-run"
            ? `Single-run evaluation stopped (${attemptStatus(record)}). Start a new run.`
            : requiresDispatchStop(record) || hasUnconfirmedCleanup(record)
            ? `Task requires dispatch to stop (${attemptStatus(record)}). Resolve authentication, storage or resource cleanup errors before continuing with --resume`
            : `Task failed (${attemptStatus(record)}); run.onError=abort stops the evaluation and remaining tasks will not run. Use --resume to continue`,
        });
        runController.abort(
          new Error(
            `Task ${record.key.unitId} ended with status ${attemptStatus(record)}; aborting the run (run.onError=abort)`,
          ),
        );
        break;
      }
    }
    retry.close();
    schedulerSignal.removeEventListener("abort", cancelQueue);
    await pipeline?.completion;
    poolClosing = true;
    await pool.close((config.experiment.run.cleanupTimeoutSeconds ?? 120) * 1000);
    progress("finalize", "Saving run status");
    const snapshot = await components.store.snapshot();
    const status = signal.aborted
      ? "cancelled"
      : resolveRunStatus(snapshot);
    await components.store.updateRun({ status, finishedAt: new Date().toISOString(), durationMs: elapsed() });
    return await components.store.snapshot();
  } catch (error) {
    pipeline?.cancel(error);
    if (!poolClosing) {
      poolClosing = true;
      try { await pool.close((config.experiment.run.cleanupTimeoutSeconds ?? 120) * 1000); }
      catch (cleanup) { error = new AggregateError([error, cleanup], "Run and shared resource cleanup failed"); }
    }
    await pipeline?.completion.catch(() => {});
    try {
      if (pipeline && !signal.aborted) {
        const roundId = pipeline.roundId;
        const snapshot = await components.store.snapshot();
        const pending = new Set(snapshot.pendingUnitIds);
        const round = snapshot.run.preparationRounds?.find(item => item.id === roundId);
        const failedPreparation = new Set(round?.units?.filter(item => item.status === "error").map(item => item.unitId));
        for (const job of jobs.filter(item => pending.has(item.unitId) && failedPreparation.has(item.unitId)))
          await savePreparationFailure({ ...job, attemptId: randomUUID() }, error);
      }
      await components.store.updateRun({
        status: signal.aborted ? "cancelled" : "error",
        finishedAt: new Date().toISOString(),
        durationMs: elapsed(),
        failure: classifyError(error, { phase: "prepare", component: "scheduler", secrets: sensitiveValues }),
      });
    } catch (storeError) {
      throw new AggregateError([error, storeError], "Run failed and final status could not be persisted");
    }
    throw error;
  } finally {
    taskQueue?.close();
    try { if (!poolClosing) await pool.close((config.experiment.run.cleanupTimeoutSeconds ?? 120) * 1000); }
    finally { await releaseImages?.(); }
  }
}
