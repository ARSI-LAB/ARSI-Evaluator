import { withJournal, retireJournal } from "../resources/recovery.js";
import { assertEnvironmentAccess } from "../validation/environment-access.js";
import { join } from "node:path";
import { OptionalDiagnostic } from "../artifacts/diagnostic.js";
import { RequestRecorder } from "../artifacts/request-observations.js";
import { evidencePath } from "../artifacts/artifacts.js";
import { performance } from "node:perf_hooks";
import type { RunComponents } from "../contracts/components.js";
import type { AttemptPaths, AttemptRecord, DomainResult, ExecutionFacts, Phase } from "../contracts/result.js";
import type { ProtocolContext } from "../contracts/protocol.js";
import type { SourceLock } from "../contracts/task.js";
import type { DispatchEntry } from "../preparation/task-preparation.js";
import type { RunTaskOptions } from "./run-task.js";
import { componentValue } from "../contracts/component.js";
import { bounded } from "./bounded.js";
import { CleanupBudget } from "../resources/cleanup.js";
import { ResourceScope } from "../resources/scope.js";
import type { CleanupEvent, CleanupPhase } from "../contracts/resources.js";
import { ResourcePool } from "./resource-pool.js";
import { meterKey } from "../results/meters.js";
import { workspace } from "../artifacts/sealing.js";
import { attemptEvidence } from "./evidence.js";
import { LiveOperation } from "../progress/live-progress.js";
import { classifyError, normalizeFailure } from "../errors/classify.js";
import { redactDiagnostic, redactEvidence } from "../errors/diagnostics.js";
import { EvaluatorError } from "../errors/evaluator-error.js";
import { VerificationError } from "../errors/verification-error.js";
import { hasUnconfirmedCleanup } from "../results/evaluation-outcome.js";
import { assertJsonValue } from "../validation/input.js";
import { protocolCredentialCheck } from "../validation/credentials.js";
import { assertAccounting, assertAssessment } from "../results/record-validation.js";
import { validateDomainRecord } from "../results/codec.js";
import { unitId } from "../preparation/task-preparation.js";

type Budget = RunTaskOptions & { started: number; startedAt: string; timeoutSeconds: number; cleanupTimeoutMs: number };
type Components = Pick<RunComponents, "protocol" | "protocolIdentity" | "domain" | "benchmark" | "environment" | "referenceOrigins"> & {
  store: Pick<RunComponents["store"], "snapshot" | "observeWorkspace" | "observeModelRequest" | "observeEvidence" | "supportsInlineObservations">;
};

export async function executeAttempt(entry: DispatchEntry, components: Components, attempt: AttemptPaths,
  source: SourceLock, parent: AbortSignal, options: Budget) {
  const { runId, unitId, attemptId } = entry.job;
  const key = Object.freeze({ runId, unitId, attemptId });
  const { requestBudget, ...budget } = options;
  const requests = new RequestRecorder(key, components.store.observeModelRequest
    ? request => components.store.observeModelRequest?.(key, request) : undefined, requestBudget);
  try { return await withJournal(key, () => executeManagedAttempt(entry, components, attempt, source, parent, budget, requests, requestBudget)); }
  finally {
    requests.close();
    await retireJournal(key);
  }
}

async function executeManagedAttempt(
  { job, preparation }: DispatchEntry, components: Components, attempt: AttemptPaths, source: SourceLock,
  parent: AbortSignal, options: Budget, requests: RequestRecorder, requestBudget: Budget["requestBudget"],
) {
  const { protocol, protocolIdentity, environment, benchmark } = components;

  const outputs = protocol.outputs ?? { execution: "execution", validation: "validation", products: "outputs" };
  const workspaceRoot = options.workspaceRoot ?? process.env.EVALUATOR_WORKSPACE_ROOT;
  const work = await workspace(attempt.root, { runId: job.runId, unitId: job.unitId, attemptId: job.attemptId }, workspaceRoot);
  const { root } = work;
  const paths = { root, verifyMounts: !!workspaceRoot, execution: join(root, evidencePath(outputs.execution)), validation: join(root, evidencePath(outputs.validation)),
    products: join(root, evidencePath(outputs.products)) };
  const { sensitiveValues: secrets = [], onProgress, pool: shared, started, startedAt, ...limits } = options;
  const rejectCredentials = protocolCredentialCheck(secrets);
  const key = Object.freeze({ runId: job.runId, unitId: job.unitId, attemptId: job.attemptId });
  components.store.observeWorkspace?.(key, { root });
  const timer = new AbortController();
  const deadline = timer.signal;
  const timeout = setTimeout(() => timer.abort(new DOMException("Unit deadline exceeded", "TimeoutError")),
    Math.max(1, Math.ceil(options.timeoutSeconds * 1000 - (performance.now() - started))));
  timeout.unref();
  const closed = new AbortController();
  const signal = AbortSignal.any([parent, deadline, closed.signal]);
  const pool = shared ?? new ResourcePool(protocol.resources ?? [], parent);
  const cleanups: Array<{ release: (signal: AbortSignal) => Promise<void>; label: string }> = [];
  const pending = new Set<Promise<unknown>>();
  let sealed = false;
  let budget: CleanupBudget | undefined;
  const cleanupBudget = () => budget ??= new CleanupBudget(limits.cleanupTimeoutMs);
  signal.addEventListener("abort", cleanupBudget, { once: true });
  const operations = new Set<Promise<unknown>>();
  const sessionNames = new Map<string, string>();
  const stages = new Set<import("../contracts/protocol.js").StageContext>();
  let sequence = 0;
  const summary: NonNullable<ExecutionFacts["cleanup"]> = { budgetMs: limits.cleanupTimeoutMs, completed: 0, issues: [] };
  let retained: unknown;
  let outcome: ExecutionFacts["executionStatus"] = "completed";
  let phase: Phase = "prepare";
  let activityStage: string | undefined;
  const facts: ExecutionFacts = {
    key, cleanup: summary, stages: [], executionStatus: "failed", cleanupStatus: "cleaned", errors: [],
    ...(preparation.state === "ready" && preparation.readiness ? { readiness: structuredClone(preparation.readiness) } : {}),
    collection: { status: "not-produced", groups: {} },
    environments: {}, startedAt, finishedAt: startedAt, durationMs: 0, phaseDurationMs: {},
  };
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  }
  const diagnostic = new OptionalDiagnostic();
  const { evidence, collect } = attemptEvidence(paths.root, signal, secrets, facts, track, protocol.incompleteEvidence);
  const defer = (release: (signal: AbortSignal) => Promise<void>, label = "") => {
    signal.throwIfAborted();
    cleanups.push({ release, label });
  };
  // A late acquisition rejects because of cancellation even when its disposal succeeds.
  // Record the disposal outcome here, independently of the acquisition promise.
  async function releaseResource(release: (active: AbortSignal) => Promise<void>, label = "") {
    const active = cleanupBudget().signal;
    try { await bounded(() => release(active), active); }
    catch (error) {
      if (!sealed) context.failure("cleanup", error, active.aborted ? "CLEANUP_TIMEOUT" : "CLEANUP_FAILED", label);
    }
  }
  const resources = pool.attempt(signal, defer, releaseResource);
  // Normal stage handoffs use the business window. At cancellation, pending
  // callbacks keep their identity and are bounded by the one remaining budget.
  const handoff = new AbortController(), collectionHandoff = new AbortController();
  const bridge = () => {
    const { signal: end, collection } = cleanupBudget();
    for (const [from, to] of [[end, handoff], [collection, collectionHandoff]] as const) {
      if (from.aborted) to.abort(from.reason);
      else from.addEventListener("abort", () => to.abort(from.reason), { once: true });
    }
  };
  if (signal.aborted) bridge();
  else signal.addEventListener("abort", bridge, { once: true });
  const remainingMs = () => Math.max(0, started + limits.timeoutSeconds * 1000 - performance.now());
  function cleanupContext(at: CleanupPhase) {
    if (budget || signal.aborted) return cleanupBudget().context(facts.executionStatus, at);
    return { signal: at === "collect" ? collectionHandoff.signal : handoff.signal, reason: "completed" as const,
      remainingMs: () => budget?.remainingMs() ?? remainingMs() };
  }
  function observe(event: CleanupEvent, error?: unknown) {
    if (sealed) return;
    if (event.status === "completed") { summary.completed++; return; }
    summary.issues.push(event);
    const collect = event.phase === "collect";
    context.failure(collect ? "collect" : "cleanup", error ?? new Error("Blocked by " + event.blockedBy),
      collect ? "ARTIFACT_COLLECTION_INCOMPLETE" : event.status === "timed-out" ? "CLEANUP_TIMEOUT" : "CLEANUP_FAILED", (sessionNames.get(event.id) ?? event.id) + ": ");
  }
  const scope = new ResourceScope("attempt", signal, cleanupContext, observe, resources.acquire, spec => resources.returnLease(spec, !hasUnconfirmedCleanup(facts)));
  // The interrupted stage can see the deadline before the host's catch block.
  // Resolve the policy once regardless of which side observes it first.
  function describeDeadline() {
    const policy = protocol.deadline?.(phase, activityStage);
    const cause = new EvaluatorError(policy?.code ?? "UNIT_TIMEOUT", "Unit deadline exceeded");
    return { policy, failure: classifyError(cause, { phase, secrets, ...(activityStage && { stage: activityStage }), ...(phase === "prepare" && { component: "task-source" }) }) };
  }
  let expired: ReturnType<typeof describeDeadline> | undefined;
  function unitDeadline() {
    if (!deadline.aborted || signal.reason !== deadline.reason) return undefined;
    return expired ??= describeDeadline();
  }
  const context: ProtocolContext = {
    observeModelRequest: requests.observe,
    ...(components.store.observeEvidence && { observeEvidence(kind, change) {
      try { components.store.observeEvidence?.(key, kind, change); }
      catch { /* An optional observer cannot abort a protocol stage. */ }
    } }),
    ...(components.referenceOrigins && { referenceOrigins: components.referenceOrigins }),
    identity: key, signal, paths: Object.freeze({ ...paths }), options: Object.freeze(limits),
    get cleanupSignal() { return signal.aborted ? cleanupBudget().collection : signal; },
    async awaitOperations() { await Promise.allSettled([...operations]); },
    openStage({ id }) {
      if (hasUnconfirmedCleanup(facts)) throw new EvaluatorError("CLEANUP_FAILED", "Previous stage cleanup is unconfirmed");
      signal.throwIfAborted();
      if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(id)) throw new TypeError("Invalid stage name");
      const controller = new AbortController();
      const active = AbortSignal.any([signal, controller.signal]);
      const began = performance.now();
      const stageScope = new ResourceScope("stage", active, cleanupContext, observe, resources.acquire, spec => resources.returnLease(spec, !hasUnconfirmedCleanup(facts)));
      let closing: Promise<void> | undefined;
      const stage: import("../contracts/protocol.js").StageContext = {
        identity: { id, sequence: ++sequence }, signal: active, resources: stageScope, evidence: context.evidence,
        activity: (name, action, settings = {}) => context.activity(name, action, {
          ...settings, signal: settings.signal ? AbortSignal.any([active, settings.signal]) : active,
        }),
        close: () => closing ??= track(stageScope.close().finally(() => {
          if (!sealed) facts.stages?.push({ name: id, sequence: stage.identity.sequence, durationMs: performance.now() - began });
          controller.abort();
          stages.delete(stage);
        })),
      };
      stages.add(stage);
      return stage;
    },
    async runStage(definition, execute) {
      const stage = context.openStage(definition);
      try { return await execute(stage); }
      finally { await stage.close(); }
    },
    remainingMs,
    get deadlineFailure() { return structuredClone(unitDeadline()?.failure); },
    prepared: preparation.state === "ready", benchmark, environment, source: structuredClone(source), unit: structuredClone(job.ref),
    component: (slot, contract) => componentValue(components.domain, slot, contract),
    evidence: {
      ...evidence,
      diagnostic: (kind, capture) => diagnostic.register(kind, capture),
      seal(directory) {
        signal.throwIfAborted();
        return track(work.seal(evidencePath(directory)));
      },
      checkpoint(value) {
        if (sealed) throw new Error("Attempt is closed");
        retained = parseResult(value, "checkpoint").payload;
      },
      retain(value) {
        if (sealed) throw new Error("Attempt is closed");
        try {
          assertJsonValue(value, "partial result");
          rejectCredentials(value);
          retained = parseResult(value, "retained evidence").payload;
        } catch (error) {
          if (!signal.aborted) throw error;
          // Invalid observations during teardown say nothing about resource release.
          context.failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE");
        }
      },
      account(value) {
        if (sealed) throw new Error("Attempt is closed");
        assertAccounting(value);
        rejectCredentials(value);
        const readings = new Map(facts.accounting?.observations.map(m => [meterKey(m), m]));
        for (const m of value.observations) readings.set(meterKey(m), structuredClone(m));
        const modelUsage = value.modelUsage ?? facts.accounting?.modelUsage;
        facts.accounting = { observations: [...readings.values()], complete: value.complete,
          ...(modelUsage && { modelUsage: structuredClone(modelUsage) }) };
      },
    },
    resources: { plan: actions => scope.plan(actions), acquire: spec => track(scope.acquire(spec)) },
    environments: {
      observe(name, metadata) {
        if (sealed) throw new Error("Attempt is closed");
        assertJsonValue(metadata, "environment metadata");
        Object.defineProperty(facts.environments, name, { enumerable: true, configurable: true, value: redactEvidence(metadata, secrets) });
      },
      async acquire({ spec, stage, access, scope: owner, signal: requested, activity }) {
        signal.throwIfAborted();
        if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(stage))
          throw new TypeError("Invalid environment request");
        assertEnvironmentAccess(spec, access);
        if (owner && !stages.has(owner)) throw new TypeError("Unknown environment stage owner");
        const active = AbortSignal.any([signal, ...(owner ? [owner.signal] : []), ...(requested ? [requested] : [])]);
        let journal: Awaited<ReturnType<typeof work.record>> | undefined;
        const lease = await (owner?.resources ?? context.resources).acquire({
          ownership: "owned", key: "environment-" + stage,
          create: () => environment.prepare(spec, paths, access, active, activity),
          cleanup: { async release(session, cleanup) {
            await session.dispose(cleanup.signal);
            await journal?.finish();
          } },
        });
        sessionNames.set("environment-" + stage + ".release", lease.value.id);
        journal = await work.record({ ownership: "owned", provider: "environment",
          ...(owner ? { scope: "stage", stage: owner.identity } : { scope: "attempt" }) }, lease.value.id);
        active.throwIfAborted();
        context.environments.observe(stage, lease.value.metadata);
        return lease;
      },
    },
    redactText: value => redactDiagnostic(value, secrets),
    redact(value) { return redactEvidence(value, secrets); },
    progress(message, at = phase) {
      signal.throwIfAborted();
      onProgress?.({ phase: at, unitId: key.unitId, attemptId: key.attemptId, message: redactDiagnostic(message, secrets) });
    },
    warn(warning) {
      if (sealed) return;
      const item = { ...warning, message: redactDiagnostic(warning.message, secrets) };
      (facts.warnings ??= []).push(item);
      onProgress?.({ phase: item.phase, warning: true, message: item.code + ": " + item.message, unitId: key.unitId, attemptId: key.attemptId });
    },
    failure(at, error, fallbackCode, prefix, cancellation, effect, diagnostic) {
      if (sealed) throw new Error("Attempt is closed");
      const failure = classifyError(error, { ...diagnostic, phase: at, secrets, ...(fallbackCode && { fallbackCode }),
        ...(at === "prepare" && { component: "task-source" }), ...(cancellation && { cancellation }) });
      if (prefix) failure.message = (redactDiagnostic(prefix, secrets) + failure.message).slice(0, 2048);
      if (failure.code === "NETWORK_FAILURE") (failure.details ??= {}).logPath = "result.json";
      facts.errors.push(failure);
      const impact = effect ?? (at === "cleanup" || at === "collect" ? "observed" : "failed");
      if (impact !== "observed") outcome = impact;
      return structuredClone(failure);
    },
    async activity(name, work, settings = {}) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) throw new TypeError("Invalid stage name");
      const at = settings.phase ?? "execute";
      const active = settings.signal ? AbortSignal.any([signal, settings.signal]) : signal;
      active.throwIfAborted();
      phase = at;
      activityStage = settings.stage ?? name;
      const start = performance.now();
      const message = redactDiagnostic(settings.message ?? name, secrets);
      context.progress(message, settings.stage ?? at);
      const operation = new LiveOperation(onProgress, { phase: settings.stage ?? at, unitId: key.unitId, attemptId: key.attemptId, message },
        secrets, undefined, [key.runId, key.unitId, key.attemptId, name].join("/"), at === "environment");
      try {
        // Cancellation ends the foreground wait, not ownership of the adapter's work.
        const result = await bounded(() => {
          const task = track(work(active, operation.activity));
          operations.add(task);
          void task.then(() => operations.delete(task), () => operations.delete(task));
          return task;
        }, active);
        operation.finish();
        return result;
      } catch (error) {
        operation.finish(active.aborted ? "cancelled" : "failed");
        throw error;
      } finally {
        if (!sealed) {
          const durationMs = performance.now() - start;
          facts.stages?.push({ name, durationMs });
          if (at === "execute") {
            const timings: Record<string, number> = facts.stageDurationMs ??= {};
            timings[name] = (Object.hasOwn(timings, name) ? timings[name]! : 0) + durationMs;
          }
          facts.phaseDurationMs[at] = (facts.phaseDurationMs[at] ?? 0) + durationMs;
        }
      }
    },
  };

  function parseResult(value: unknown, label: string): DomainResult {
    const payload = protocol.codec.parse(value);
    assertJsonValue(payload, label);
    rejectCredentials(payload);
    return { schema: protocol.codec.schema, version: protocol.codec.version, payload: structuredClone(payload) };
  }
  function assess({ payload }: DomainResult) {
    const decision = protocol.assess(structuredClone(payload), structuredClone(facts));
    assertAssessment(decision);
    rejectCredentials(decision);
    protocol.codec.validateAssessment?.(structuredClone(payload), structuredClone(decision), structuredClone(facts));
    return structuredClone(decision);
  }

  let result: AttemptRecord["result"];
  let assessment: AttemptRecord["assessment"] | undefined;
  try {
    if (preparation.state === "failed") throw new Error(preparation.failure.message);
    const raw = preparation.state === "on-demand"
      ? await context.activity("prepare", active => benchmark.prepare(job.ref, source, active),
        { phase: "prepare", message: "Preparing evaluation unit" })
      : preparation.unit;
    if (unitId(raw) !== job.unitId) throw new TypeError("Prepared task identity mismatch");
    await bounded(async () => benchmark.validatePrerequisites?.(job.ref, () => components.store.snapshot()), signal);
    const task = protocol.parseTask(raw);
    phase = "execute";
    const output = await bounded(() => track(protocol.execute(task, context)), signal);
    signal.throwIfAborted();
    result = parseResult(output, "protocol result");
    facts.executionStatus = outcome;
    assessment = assess(result);
  } catch (error) {
    const infrastructure = parent.aborted && parent.reason?.origin === "infrastructure";
    const timedOut = parent.aborted ? undefined : unitDeadline();
    const policy = timedOut?.policy;
    const code = error instanceof VerificationError ? "VERIFY_RESULT_INVALID" : undefined;
    if (preparation.state === "failed") facts.errors.push(normalizeFailure(preparation.failure, secrets));
    else if (timedOut) facts.errors.push(timedOut.failure);
    else context.failure(phase, error, code, undefined, infrastructure ? "infrastructure" : parent.aborted ? "user" : undefined,
      undefined, activityStage ? { stage: activityStage } : undefined);
    facts.executionStatus = infrastructure ? "failed" : parent.aborted ? "cancelled" : timedOut ? "timed-out" : "failed";
    assessment = undefined;
    result = undefined;
    if (policy?.result !== undefined) {
      try {
        result = parseResult(policy.result, "timeout result");
        assessment = assess(result);
      } catch (cause) {
        context.failure("execute", cause);
        assessment = undefined;
        result = undefined;
      }
    }
  } finally {
    clearTimeout(timeout);
    const cleanupStarted = performance.now();
    closed.abort();
    onProgress?.({ phase: "cleanup", unitId: key.unitId, attemptId: key.attemptId, message: "Releasing attempt resources" });
    const failed = (error: unknown) => context.failure("cleanup", error, "CLEANUP_FAILED");
    if (pending.size) {
      const drain = cleanupBudget().collection;
      try { await bounded(() => Promise.allSettled([...pending]), drain); }
      catch (error) { context.failure("cleanup", error, "CLEANUP_TIMEOUT", "Waiting for in-flight operations: "); }
    }
    await releaseResource(async active => {
      await Promise.all([...stages].map(stage => stage.close()));
      active.throwIfAborted();
      await scope.close();
    });
    for (const { release, label } of cleanups.reverse()) await releaseResource(release, label);
    resources.release(!hasUnconfirmedCleanup(facts));
    if (!shared) await pool.close(cleanupBudget().remainingMs()).catch(failed);
    facts.phaseDurationMs.cleanup = (facts.phaseDurationMs.cleanup ?? 0) + performance.now() - cleanupStarted;
    const policy = expired?.policy;
    if ((parent.aborted || facts.executionStatus === "timed-out") && retained !== undefined && (!result || policy?.withEvidence)) {
      try {
        const partial = parseResult(retained, "interrupted result");
        if (!result) result = partial;
        else if (policy?.withEvidence && assessment) {
          const enriched = parseResult(policy.withEvidence(partial.payload), "timeout evidence");
          protocol.codec.validateAssessment?.(structuredClone(enriched.payload), structuredClone(assessment), structuredClone(facts));
          result = enriched;
        }
      } catch (error) { context.failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE"); }
    }
    if (facts.accounting && (facts.executionStatus === "timed-out" || facts.executionStatus === "cancelled"))
      facts.accounting.complete = false;
    requests.stop();
    diagnostic.stop(rejectCredentials);
    sealed = true;
  }

  onProgress?.({ phase: "collect", unitId: key.unitId, attemptId: key.attemptId, message: "Collecting attempt evidence" });
  facts.cleanupStatus = hasUnconfirmedCleanup(facts) ? "unconfirmed" : "cleaned";
  const uncertain = facts.cleanupStatus === "unconfirmed";
  if (uncertain) summary.quarantine = await work.quarantine();
  const files = await collect(uncertain ? work.stable : root);
  await work.publish(files.files.map(file => file.path), uncertain);
  // Optional diagnostics never participate in mandatory evidence selection or assessment.
  const inline = components.store.supportsInlineObservations === true && options.receiverSupportsInlineObservations !== false;
  if (!await requests.seal(attempt.root, files, inline)) {
    const warning = { phase: "collect", code: "RUNTIME_OBSERVATIONS_INCOMPLETE",
      message: "Optional model request observations could not be saved" } as const;
    (facts.warnings ??= []).push(warning);
    onProgress?.({ phase: warning.phase, warning: true, message: warning.message, unitId: key.unitId, attemptId: key.attemptId });
  }
  if (!await diagnostic.seal(attempt.root, files, requestBudget)) {
    const warning = { phase: "collect", code: "OPTIONAL_EVIDENCE_INCOMPLETE",
      message: "Optional protocol observations could not be saved" } as const;
    (facts.warnings ??= []).push(warning);
    onProgress?.({ phase: warning.phase, warning: true, message: warning.message, unitId: key.unitId, attemptId: key.attemptId });
  }
  facts.durationMs = performance.now() - started;
  facts.finishedAt = new Date().toISOString();
  const record: AttemptRecord = { schemaVersion: 4, ...facts,
    assessment: assessment ?? { status: "unavailable", reason: facts.errors[0]?.code ?? "No assessment" },
    ...(result && { result }) };
  validateDomainRecord(record, protocolIdentity, protocol.codec);
  return { record, files };
}
