import type { ProtocolContext } from "../../core/contracts/protocol.js";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { Phase, Usage } from "../../core/contracts/result.js";
import type { MeasurementStep, PreparedWorkload, WorkloadBenchmark } from "./workload.js";
import { publishArtifactDirectory } from "../../core/artifacts/directory-collection.js";
import { moveStepEvidence } from "../../core/artifacts/step-evidence.js";
import { VerificationError } from "../../core/errors/verification-error.js";
import { driverContract } from "./contracts.js";
import { assertMeasurement, type InferenceResult } from "./result.js";

async function openSession(input: PreparedWorkload, context: ProtocolContext) {
  const driver = context.component("driver", driverContract);
  const { environment, prepared } = context;
  const spec = input.environment;
  if (prepared) return context.environments.acquire(spec, "solve");
  const installation = await driver.runtimeInstallation?.(context.signal);
  if (installation) {
    if (!environment.supportsRuntimeInstallation) throw new Error("Environment cannot install the workload runtime");
    await environment.installRuntime?.(installation, context.signal, spec);
  }
  return context.environments.acquire({ ...spec, runtime: [...spec.runtime, ...driver.requirements()],
    ...(installation && { installation }) }, "solve");
}

async function measure(task: PreparedWorkload, name: string, service: boolean, session: EnvironmentSession,
  benchmark: WorkloadBenchmark, context: ProtocolContext): Promise<MeasurementStep> {
  const { paths, identity: key, evidence } = context;
  const driver = context.component("driver", driverContract);
  const step: MeasurementStep = { name, measurement: null, verdict: null, errors: [], evidencePath: name,
    startedAt: new Date().toISOString(), finishedAt: "" };
  const spec = task.artifactDirectory;
  if (driver.trajectory) evidence.trajectory(service ? name : undefined);
  evidence.artifacts(spec || service ? name + "/outputs" : "artifacts");
  if (spec) evidence.require(...spec.requiredFiles.map(file => [name, "outputs", file].join("/")));
  let phase: Phase = "execute";
  try {
    const measured = await context.stage(name, async (signal, activity) => {
      const active = { key, paths, signal, activity, warning: (item: Omit<Parameters<typeof context.warn>[0], "phase">) =>
        context.warn({ phase: "execute", ...item }) };
      const handle = await driver.prepare?.(session, active);
      try {
        signal.throwIfAborted();
        return handle ? await handle.runWorkload(task.workload, active) : await driver.runWorkload(task.workload, session, active);
      } finally {
        if (handle?.dispose) await handle.dispose(AbortSignal.timeout(context.options.cleanupTimeoutMs))
          .catch(error => step.errors.push(context.failure("cleanup", error, "CLEANUP_FAILED")));
      }
    });
    assertMeasurement(measured);
    step.measurement = measured;
    phase = "verify";
    step.verdict = await context.stage("validate", signal => benchmark.verifyMeasurement(task, measured, signal), { phase });
  } catch (error) {
    if (!context.signal.aborted)
      step.errors.push(context.failure(phase, error, error instanceof VerificationError ? "VERIFY_RESULT_INVALID" : undefined));
  } finally {
    const cleanup = AbortSignal.timeout(context.options.cleanupTimeoutMs);
    await session.quiesce?.(cleanup).catch(error => step.errors.push(context.failure("cleanup", error, "CLEANUP_FAILED")));
    const collectError = (error: unknown) => step.errors.push(context.failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE"));
    if (spec && spec.source !== "driver") await publishArtifactDirectory(session, paths.root, spec, cleanup).catch(collectError);
    if (service) await moveStepEvidence(paths.root, name, key).catch(collectError);
    step.finishedAt = new Date().toISOString();
  }
  return step;
}

export async function executeWorkload(task: PreparedWorkload, context: ProtocolContext, benchmark: WorkloadBenchmark,
  service: boolean): Promise<InferenceResult> {
  if (task.steps && !benchmark.evaluateSteps) throw new TypeError("Multi-step measurements require a stop rule");
  const session = await context.stage("environment", () => openSession(task, context), { phase: "environment" });
  const settled = Promise.withResolvers<void>();
  context.resources.defer(() => settled.promise);
  const steps: MeasurementStep[] = [];
  const result: InferenceResult = { measurement: null, verdict: null };
  try {
    for (const item of task.steps ?? [{ name: task.artifactDirectory?.name ?? "performance", task }]) {
      context.signal.throwIfAborted();
      const step = await measure(item.task, item.name, service, session, benchmark, context);
      steps.push(step);
      result.measurement = step.measurement;
      result.verdict = step.verdict;
      if (!task.steps) break;
      result.steps = steps;
      if (step.errors.length) break;
      try {
        const decision = benchmark.evaluateSteps!(task, steps);
        result.verdict = decision.verdict;
        if (!decision.continue) break;
      } catch (error) {
        step.errors.push(context.failure("verify", error, "VERIFY_RESULT_INVALID"));
        result.verdict = null;
        break;
      }
    }
    const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
    for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
      for (const step of steps) {
        const count = step.measurement?.usage[key];
        if (count != null) usage[key] = (usage[key] ?? 0) + count;
      }
    }
    if (context.signal.aborted) context.evidence.retain(result);
    else context.evidence.account({ usage, cost: null, currency: null, complete: steps.every(step => !!step.measurement) });
    return result;
  } finally {
    settled.resolve();
  }
}
