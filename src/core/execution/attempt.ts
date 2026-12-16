import { performance } from "node:perf_hooks";
import type { RunComponents } from "../contracts/components.js";
import type { AttemptPaths, AttemptRecord, ExecutionFacts, Phase } from "../contracts/result.js";
import type { ProtocolContext } from "../contracts/protocol.js";
import type { SourceLock } from "../contracts/task.js";
import type { DispatchEntry } from "../preparation/task-preparation.js";
import type { RunTaskOptions } from "./run-task.js";
import { componentValue } from "../contracts/component.js";
import { bounded } from "./bounded.js";
import { ResourcePool } from "./resource-pool.js";
import { attemptEvidence } from "./evidence.js";
import { LiveOperation } from "../progress/live-progress.js";
import { classifyError, normalizeFailure } from "../errors/classify.js";
import { redactDiagnostic, redactEvidence } from "../errors/diagnostics.js";
import { EvaluatorError } from "../errors/evaluator-error.js";
import { VerificationError } from "../errors/verification-error.js";
import { hasUnconfirmedCleanup } from "../results/evaluation-outcome.js";
import { assertJsonValue } from "../validation/input.js";
import { protocolCredentialCheck } from "../validation/credentials.js";
import { assertAssessment } from "../results/record-validation.js";
import { validateDomainRecord } from "../results/codec.js";
import { unitId } from "../preparation/task-preparation.js";

type Budget = RunTaskOptions & { started: number; startedAt: string; timeoutSeconds: number; cleanupTimeoutMs: number };
type Components = Pick<RunComponents, "protocol" | "protocolIdentity" | "domain" | "benchmark" | "environment"> & { store: Pick<RunComponents["store"], "snapshot"> };

export async function executeAttempt(
  { job, preparation }: DispatchEntry, components: Components, paths: AttemptPaths, source: SourceLock,
  parent: AbortSignal, options: Budget,
) {
  const { protocol, protocolIdentity, environment, benchmark } = components;
  const { sensitiveValues: secrets = [], onProgress, pool: shared, started, startedAt, ...limits } = options;
  const rejectCredentials = protocolCredentialCheck(secrets);
  const key = Object.freeze({ runId: job.runId, taskId: job.taskId, attemptId: job.attemptId });
  const timer = new AbortController();
  const deadline = timer.signal;
  const timeout = setTimeout(() => timer.abort(new DOMException("Unit deadline exceeded", "TimeoutError")),
    Math.max(1, Math.ceil(options.timeoutSeconds * 1000 - (performance.now() - started))));
  timeout.unref();
  const closed = new AbortController();
  const signal = AbortSignal.any([parent, deadline, closed.signal]);
  const pool = shared ?? new ResourcePool(protocol.resources ?? [], parent);
  const cleanups: Array<(signal: AbortSignal) => Promise<void>> = [];
  const pending = new Set<Promise<unknown>>();
  let sealed = false;
  let retained: unknown;
  let outcome: ExecutionFacts["executionStatus"] = "completed";
  let phase: Phase = "prepare";
  const facts: ExecutionFacts = {
    key, stages: [], executionStatus: "failed", cleanupStatus: "cleaned", errors: [],
    ...(preparation.state === "ready" && preparation.readiness ? { readiness: structuredClone(preparation.readiness) } : {}),
    collection: { trajectory: "not-produced", artifacts: "not-produced" },
    environments: {}, startedAt, finishedAt: startedAt, durationMs: 0, phaseDurationMs: {},
  };
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  }
  const { evidence, collect } = attemptEvidence(paths.root, signal, secrets, facts, track);
  const defer = (cleanup: (active: AbortSignal) => Promise<void>) => {
    signal.throwIfAborted();
    cleanups.push(cleanup);
  };
  const resources = pool.attempt(signal, defer);
  const context: ProtocolContext = {
    identity: key, signal, paths: Object.freeze({ ...paths }), options: Object.freeze(limits),
    prepared: preparation.state === "ready", benchmark, environment, source: structuredClone(source), unit: structuredClone(job.ref),
    component: (slot, contract) => componentValue(components.domain, slot, contract),
    evidence: { ...evidence, retain(value) {
      if (sealed) throw new Error("Attempt is closed");
      assertJsonValue(value, "partial result");
      rejectCredentials(value);
      retained = structuredClone(value);
    } },
    resources: { defer, acquire: spec => track(resources.acquire(spec)) },
    environments: {
      observe(name, metadata) {
        if (sealed) throw new Error("Attempt is closed");
        assertJsonValue(metadata, "environment metadata");
        Object.defineProperty(facts.environments, name, { enumerable: true, configurable: true, value: redactEvidence(metadata, secrets) });
      },
      acquire(spec, purpose = "verify") {
        signal.throwIfAborted();
        return track(environment.prepare(spec, paths, purpose, signal).then(async session => {
          if (signal.aborted) {
            await session.dispose(AbortSignal.timeout(limits.cleanupTimeoutMs));
            signal.throwIfAborted();
          }
          defer(active => session.dispose(active));
          context.environments.observe(purpose, session.metadata);
          return session;
        }));
      },
    },
    redactText: value => redactDiagnostic(value, secrets),
    redact(value) { return redactEvidence(value, secrets); },
    progress(message, at = phase) {
      signal.throwIfAborted();
      onProgress?.({ phase: at, taskId: key.taskId, attemptId: key.attemptId, message: redactDiagnostic(message, secrets) });
    },
    warn(warning) {
      if (sealed) return;
      const item = { ...warning, message: redactDiagnostic(warning.message, secrets) };
      (facts.warnings ??= []).push(item);
      onProgress?.({ phase: item.phase, warning: true, message: item.code + ": " + item.message, taskId: key.taskId, attemptId: key.attemptId });
    },
    failure(at, error, fallbackCode, prefix, cancellation, effect) {
      if (sealed) throw new Error("Attempt is closed");
      const failure = classifyError(error, { phase: at, secrets, ...(fallbackCode && { fallbackCode }),
        ...(at === "prepare" && { component: "task-source" }), ...(cancellation && { cancellation }) });
      if (prefix) failure.message = (redactDiagnostic(prefix, secrets) + failure.message).slice(0, 2048);
      if (failure.code === "NETWORK_FAILURE") (failure.details ??= {}).logPath = "result.json";
      facts.errors.push(failure);
      const impact = effect ?? (at === "cleanup" || at === "collect" ? "observed" : "failed");
      if (impact !== "observed") outcome = impact;
      return structuredClone(failure);
    },
    async stage(name, work, settings = {}) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) throw new TypeError("Invalid stage name");
      const at = settings.phase ?? "execute";
      phase = at;
      const active = settings.signal ? AbortSignal.any([signal, settings.signal]) : signal;
      active.throwIfAborted();
      const start = performance.now();
      const message = redactDiagnostic(settings.message ?? name, secrets);
      context.progress(message, at);
      const operation = new LiveOperation(onProgress, { phase: at, taskId: key.taskId, attemptId: key.attemptId, message },
        secrets, undefined, [key.runId, key.taskId, key.attemptId, name].join("/"), at === "environment");
      try {
        const result = await bounded(() => work(active, operation.activity), active);
        operation.finish();
        return result;
      } catch (error) {
        operation.finish(active.aborted ? "cancelled" : "failed");
        throw error;
      } finally {
        if (!sealed) {
          const durationMs = performance.now() - start;
          facts.stages?.push({ name, durationMs });
          facts.phaseDurationMs[at] = (facts.phaseDurationMs[at] ?? 0) + durationMs;
        }
      }
    },
  };

  let result: AttemptRecord["result"];
  let assessment: AttemptRecord["assessment"] | undefined;
  try {
    if (preparation.state === "failed") throw new Error(preparation.failure.message);
    context.progress("Preparing evaluation unit", "prepare");
    const raw = preparation.state === "on-demand"
      ? await bounded(() => benchmark.prepare(job.ref, source, signal), signal) : preparation.task;
    if (unitId(raw) !== job.taskId) throw new TypeError("Prepared task identity mismatch");
    await bounded(async () => benchmark.validatePrerequisites?.(job.ref, () => components.store.snapshot()), signal);
    const task = protocol.parseTask(raw);
    phase = "execute";
    const output = await bounded(() => protocol.execute(task, context), signal);
    signal.throwIfAborted();
    const payload = protocol.codec.parse(output);
    assertJsonValue(payload, "protocol result");
    rejectCredentials(payload);
    result = { schema: protocol.codec.schema, version: protocol.codec.version, payload: structuredClone(payload) };
    facts.executionStatus = outcome;
    assessment = protocol.assess(structuredClone(payload), structuredClone(facts));
    assertAssessment(assessment);
    rejectCredentials(assessment);
    protocol.codec.validateAssessment?.(payload, structuredClone(assessment), structuredClone(facts));
  } catch (error) {
    const heartbeat = parent.aborted && parent.reason?.code === "RAY_HEARTBEAT_TIMEOUT";
    const timedOut = deadline.aborted && signal.reason === deadline.reason;
    const policy = timedOut ? protocol.deadline?.(phase) : undefined;
    const cause = timedOut ? new EvaluatorError(policy?.code ?? "UNIT_TIMEOUT", "Unit deadline exceeded") : error;
    const code = error instanceof VerificationError ? "VERIFY_RESULT_INVALID" : undefined;
    if (preparation.state === "failed") facts.errors.push(normalizeFailure(preparation.failure, secrets));
    else context.failure(phase, cause, code, undefined, heartbeat ? "infrastructure" : parent.aborted ? "user" : undefined);
    facts.executionStatus = heartbeat ? "failed" : parent.aborted ? "cancelled" : timedOut ? "timed-out" : "failed";
    assessment = undefined;
    result = undefined;
    if (policy?.result !== undefined) {
      try {
        const payload = protocol.codec.parse(policy.result);
        assertJsonValue(payload, "timeout result");
        rejectCredentials(payload);
        result = { schema: protocol.codec.schema, version: protocol.codec.version, payload };
        assessment = protocol.assess(structuredClone(payload), structuredClone(facts));
        assertAssessment(assessment);
        rejectCredentials(assessment);
        protocol.codec.validateAssessment?.(payload, structuredClone(assessment), structuredClone(facts));
      } catch (cause) {
        context.failure("execute", cause);
        assessment = undefined;
        result = undefined;
      }
    }
  } finally {
    clearTimeout(timeout);
    closed.abort();
    onProgress?.({ phase: "cleanup", taskId: key.taskId, attemptId: key.attemptId, message: "Releasing attempt resources" });
    const failed = (error: unknown) => context.failure("cleanup", error, "CLEANUP_FAILED");
    if (pending.size) {
      const drain = AbortSignal.timeout(limits.cleanupTimeoutMs);
      await bounded(() => Promise.allSettled([...pending]), drain).catch(failed);
    }
    // Let cooperative adapters start their cancellation drain before imposing the release budget.
    if (cleanups.length && (deadline.aborted || parent.aborted)) await new Promise<void>(resolve => setImmediate(resolve));
    for (const release of cleanups.reverse()) {
      const active = AbortSignal.timeout(limits.cleanupTimeoutMs);
      try { await bounded(() => release(active), active); }
      catch (error) { context.failure("cleanup", error, active.aborted ? "CLEANUP_TIMEOUT" : "CLEANUP_FAILED"); }
    }
    resources.release(!hasUnconfirmedCleanup(facts));
    if (!shared) await pool.close(limits.cleanupTimeoutMs).catch(failed);
    if (!result && retained !== undefined) {
      try {
        const payload = protocol.codec.parse(retained);
        assertJsonValue(payload, "interrupted result");
        rejectCredentials(payload);
        result = { schema: protocol.codec.schema, version: protocol.codec.version, payload: structuredClone(payload) };
      } catch (error) { context.failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE"); }
    }
    sealed = true;
  }

  onProgress?.({ phase: "collect", taskId: key.taskId, attemptId: key.attemptId, message: "Collecting attempt evidence" });
  const files = await collect();
  facts.cleanupStatus = hasUnconfirmedCleanup(facts) ? "unconfirmed" : "cleaned";
  facts.durationMs = performance.now() - started;
  facts.finishedAt = new Date().toISOString();
  const record: AttemptRecord = { schemaVersion: 2, ...facts,
    assessment: assessment ?? { status: "unavailable", reason: facts.errors[0]?.code ?? "No assessment" },
    ...(result && { result }) };
  validateDomainRecord(record, protocolIdentity, protocol.codec);
  return { record, files };
}
