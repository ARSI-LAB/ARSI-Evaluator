import { executionAccess } from "../../core/validation/environment-access.js";
import { tokenMeters } from "../../core/results/meters.js";
import { lstat, mkdir } from "node:fs/promises";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { ProtocolContext } from "../../core/contracts/protocol.js";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { Phase, Usage } from "../../core/contracts/result.js";
import type { MeasurementStep, PreparedWorkload, WorkloadBenchmark, WorkloadDriver } from "./workload.js";
import { publishArtifactDirectory } from "../../core/artifacts/directory-collection.js";
import { checkedPath } from "../../core/artifacts/artifacts.js";
import { moveStepEvidence } from "../../core/artifacts/step-evidence.js";
import { declaredErrorCode } from "../../core/errors/classify.js";
import { VerificationError } from "../../core/errors/verification-error.js";
import { driverContract } from "./contracts.js";
import { assertMeasurement, type InferenceResult } from "./result.js";

async function openSession(input: PreparedWorkload, context: ProtocolContext) {
  const driver = context.component("driver", driverContract);
  const { environment, prepared } = context;
  await mkdir(context.paths.execution, { recursive: true });
  const spec = input.environment;
  if (prepared) return (await context.environments.acquire({ spec, stage: "load", access: executionAccess })).value;
  const installation = await driver.runtimeInstallation?.(context.signal);
  if (installation) {
    if (!environment.supportsRuntimeInstallation) throw new Error("Environment cannot install the workload runtime");
    await environment.installRuntime?.(installation, context.signal, spec);
  }
  return (await context.environments.acquire({ stage: "load", access: executionAccess, spec: { ...spec, runtime: [...spec.runtime, ...driver.requirements()],
    ...(installation && { installation }) } })).value;
}

async function runDriver(driver: WorkloadDriver, task: PreparedWorkload, session: EnvironmentSession,
  active: AttemptContext, context: ProtocolContext, step: MeasurementStep) {
  return context.runStage({ id: step.name }, async stage => {
    active = { ...active, resources: stage.resources };
    if (!driver.prepare) return driver.runWorkload(task.workload, session, active);
    const { value } = await stage.resources.acquire({ key: "driver", ownership: "owned",
      create: () => driver.prepare!(session, active),
      cleanup: { release: async (handle, cleanup) => handle?.dispose?.(cleanup.signal) },
    });
    active.signal.throwIfAborted();
    return value ? value.runWorkload(task.workload, active) : driver.runWorkload(task.workload, session, active);
  });
}

async function measure(task: PreparedWorkload, name: string, session: EnvironmentSession,
  benchmark: WorkloadBenchmark, context: ProtocolContext, options: { service: boolean; resume: boolean; multi: boolean }): Promise<MeasurementStep> {
  const { service, resume, multi } = options;
  const { paths, identity: key, evidence } = context;
  const driver = context.component("driver", driverContract);
  const step: MeasurementStep = { name, measurement: null, verdict: null, errors: [], evidencePath: name,
    startedAt: new Date().toISOString(), finishedAt: "" };
  if (resume && session.quiesce) {
    const { network, executionUsers } = task.environment;
    try {
      await context.activity("resume", async signal => {
        if (!session.resumePublicAccess) throw new Error("Measurement environment cannot resume a quiesced session");
        await session.resumePublicAccess(network, signal, executionUsers);
      }, { phase: "environment" });
    } catch (error) {
      if (!context.signal.aborted) step.errors.push(context.failure("environment", error));
      step.finishedAt = new Date().toISOString();
      return step;
    }
  }
  const spec = task.artifactDirectory;
  const prefix = service ? name + "/" : "";
  if (driver.trajectory) evidence.trajectory(prefix + "driver/trajectory.json", prefix + "driver/session.jsonl",
    service ? { stage: name } : { primary: true });
  evidence.register(name + "/agentx-summary.json", { kind: "agentx-summary", ...(service && { stage: name }) });
  evidence.register(name + "/outputs", { kind: "measurement", stage: name, group: name }, true);
  evidence.register(name + "/outputs/session.jsonl", { kind: "request-records", stage: name, group: "request-records", format: "jsonl" });
  evidence.artifacts(spec || service ? name + "/outputs" : "artifacts");
  const required = spec?.requiredFiles.map(file => [name, "outputs", file].join("/")) ?? [];
  if (required.length) evidence.require(...required);
  const collect = async (cleanup: AbortSignal) => {
    try {
      await session.quiesce?.(cleanup);
      cleanup.throwIfAborted();
    } catch (error) {
      step.errors.push(context.failure("cleanup", error, "CLEANUP_FAILED"));
      return;
    }
    const collectError = (error: unknown) => step.errors.push(context.failure("collect", error,
      "ARTIFACT_COLLECTION_INCOMPLETE", undefined, undefined, multi ? "failed" : "observed"));
    if (spec && spec.source !== "driver") await publishArtifactDirectory(session, paths.root, spec, cleanup).catch(collectError);
    let trajectoryComplete = false;
    if (service && !cleanup.aborted) {
      try { trajectoryComplete = await moveStepEvidence(paths.root, name, key,
        ["driver", "validation", "logs", "artifacts", "collect"], "driver/trajectory.json"); }
      catch (error) { collectError(error); }
    }
    // The final file inventory runs after assessment. Check mandatory outputs before advancing to another step.
    if (multi && !step.errors.length) {
      try {
        cleanup.throwIfAborted();
        if (service && driver.trajectory && !trajectoryComplete) throw new Error("Incomplete measurement trajectory: " + name);
        const files = service && driver.trajectory ? [...required, name + "/driver/session.jsonl"] : required;
        for (const file of files) {
          if (!(await lstat(await checkedPath(paths.root, file))).isFile()) throw new Error("Missing measurement file: " + file);
        }
      } catch (error) { collectError(error); }
    }
  };
  // On interruption the host drains the actual stage before running deferred actions.
  // Do not move files if a driver is still writing when the drain budget expires.
  let writing = false;
  let deferred = false;
  context.resources.plan([{ id: name + ".export", phase: "collect", async run({ signal }) {
    if (deferred && !writing) await collect(signal);
  } }]);
  let phase: Phase = "execute";
  try {
    const measured = await context.activity(name, async (signal, activity) => {
      writing = true;
      try {
        return await runDriver(driver, task, session, {
          key, paths, signal, activity, warning: item => context.warn({ phase: "execute", ...item }),
        }, context, step);
      } catch (error) {
        if (signal.aborted && error !== signal.reason && !(error instanceof Error && error.name === "AbortError"))
          step.errors.push(context.failure("cleanup", error, "CLEANUP_FAILED"));
        throw error;
      } finally { writing = false; }
    });
    assertMeasurement(measured);
    step.measurement = measured;
    phase = "execute";
    step.verdict = await context.activity("validate", signal => benchmark.verifyMeasurement(task, measured, signal), { phase });
  } catch (error) {
    if (!context.signal.aborted) {
      const code = declaredErrorCode(error);
      if (code === "CLEANUP_FAILED" || code === "CLEANUP_TIMEOUT")
        step.errors.push(context.failure("cleanup", error, code, undefined, undefined, "failed"));
      else step.errors.push(context.failure(phase, error, error instanceof VerificationError ? "VERIFY_RESULT_INVALID" : undefined));
    }
  } finally {
    deferred = context.signal.aborted;
    if (!deferred) await collect(context.signal);
    step.finishedAt = new Date().toISOString();
  }
  return step;
}

export async function executeWorkload(task: PreparedWorkload, context: ProtocolContext, benchmark: WorkloadBenchmark,
  service: boolean): Promise<InferenceResult> {
  if (task.steps && !benchmark.evaluateSteps) throw new TypeError("Multi-step measurements require a stop rule");
  const session = await context.activity("environment", () => openSession(task, context), { phase: "environment" });
  const steps: MeasurementStep[] = [];
  const result: InferenceResult = { measurement: null, verdict: null };
  for (const item of task.steps ?? [{ name: task.artifactDirectory?.name ?? "performance", task }]) {
    context.signal.throwIfAborted();
    const step = await measure(item.task, item.name, session, benchmark, context,
      { service, resume: steps.length > 0, multi: !!task.steps });
    steps.push(step);
    result.measurement = step.measurement;
    if (!task.steps) {
      result.verdict = step.verdict;
      break;
    }
    result.steps = steps;
    context.evidence.checkpoint(result);
    if (step.errors.length || context.signal.aborted) break;
    await context.evidence.seal(item.name);
    try {
      const decision = benchmark.evaluateSteps!(task, steps);
      // Only a terminal benchmark decision can certify the whole measurement.
      if (!decision.continue) {
        result.verdict = decision.verdict;
        break;
      }
      if (steps.length === task.steps.length) throw new Error("Benchmark requested a step beyond the measurement plan");
    } catch (error) {
      // The sealed measurement already passed validation. This failure belongs to the plan.
      context.failure("execute", error, "VERIFY_RESULT_INVALID", undefined, undefined, undefined, { stage: "validate" });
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
  context.evidence.account(tokenMeters({ usage, cost: null, currency: null, complete: steps.every(step => !!step.measurement) }));
  return result;
}
