import { performance } from "node:perf_hooks";
import type { EnvironmentSpec } from "../../../core/contracts/environment.js";
import type { EvaluationProtocol } from "../../../core/contracts/protocol.js";
import { imagePreparationProgress } from "../../../core/preparation/preparation-progress.js";
import { LiveOperation } from "../../../core/progress/live-progress.js";
import { withPreparationTimeout } from "../../../core/preparation/preparation-timeout.js";
import { materializeVerificationRuntime } from "./verification-runtime.js";
import { isHarnessBenchmark, isHarnessTask } from "../contracts.js";

export const materializeHarness: NonNullable<EvaluationProtocol["materialize"]> = async (task, {
  environment, executor, benchmark, signal, preparation: context, onProgress, installation,
}) => {
  if (!isHarnessTask(task) || !isHarnessBenchmark(benchmark)) throw new TypeError("Invalid harness preparation");
  if (!environment.materialize) throw new Error("Environment must implement materialize() for planned preparation");
  const { timing, roundId, attemptId } = context;
  const base = { phase: "prepare", taskId: task.input.id, ...(attemptId ? { attemptId } : {}) };
  const materialize = async (spec: EnvironmentSpec, purpose: "solve" | "verify", stageSignal: AbortSignal) => {
    stageSignal.throwIfAborted();
    const phase = purpose === "solve" ? "solveEnvironment" : "verifyEnvironment";
    const started = performance.now();
    const operation = new LiveOperation(onProgress, { ...base,
      message: `Preparing ${purpose === "solve" ? "solve" : "verify"} image and runtime environment` }, undefined, undefined,
      `${roundId}/${task.input.id}/${phase}`, purpose === "verify" || task.verifyEnv === null);
    try {
      const ready = await environment.materialize!(spec, stageSignal,
        imagePreparationProgress(task.input.id, purpose, onProgress),
        purpose === "verify" ? event => operation.activity({ activity: event.activity ?? true }) : operation.activity,
        { taskId: task.input.id, phase: purpose });
      stageSignal.throwIfAborted();
      if (timing && ready.preparationTiming) {
        timing.imagePhaseDurationMs ??= {};
        timing.imagePhaseDurationMs[purpose] = ready.preparationTiming;
      }
      operation.finish();
      return ready;
    } catch (error) { operation.finish(signal.aborted ? "cancelled" : "failed"); throw error; }
    finally { if (timing) timing.phaseDurationMs[phase] = performance.now() - started; }
  };
  const stage = <T>(purpose: "solve" | "verify", work: (signal: AbortSignal) => Promise<T>) =>
    withPreparationTimeout(purpose,
      context.environmentTimeoutSeconds ?? task.preparationTimeoutSeconds?.[purpose] ?? context.defaultTimeoutSeconds,
      context.concurrency, signal, work, budget => {
        if (timing) (timing.environmentTimeouts ??= {})[purpose] = budget;
        onProgress?.({ ...base, message: `Preparing ${purpose} environment; timeout ${budget.timeoutSeconds}s (base ${budget.baseSeconds}s × ${budget.multiplier}; preparation concurrency ${budget.concurrency})` });
      });
  const solveEnv = await stage("solve", async stageSignal => {
    const runtime = await installation(stageSignal);
    if (runtime && !environment.supportsRuntimeInstallation)
      throw new Error("Environment cannot install the solver runtime");
    return materialize({ ...task.solveEnv,
      runtime: [...task.solveEnv.runtime, ...(executor?.requirements() ?? [])], ...(runtime ? { installation: runtime } : {}),
    }, "solve", stageSignal);
  });
  if (!task.verifyEnv && !task.steps?.some(step => step.task.verifyEnv) && !benchmark.verificationRuntime)
    return { ...task, solveEnv };
  const preparedTask = await stage("verify", async stageSignal => {
    const verifyEnv = task.verifyEnv ? await materialize(task.verifyEnv, "verify", stageSignal) : null;
    const prepared = { ...task, solveEnv, verifyEnv };
    if (task.steps) {
      prepared.steps = [];
      for (const [index, step] of task.steps.entries()) {
        const stepVerifyEnv = index === 0 ? verifyEnv : step.task.verifyEnv ? await materialize(step.task.verifyEnv, "verify", stageSignal) : null;
        prepared.steps.push({ ...step, task: { ...step.task, verifyEnv: stepVerifyEnv } });
      }
    }
    if (!benchmark.verificationRuntime) return prepared;
    const started = performance.now();
    const operation = new LiveOperation(onProgress, { ...base, message: "Preparing verifier runtime" }, undefined, undefined,
      `${roundId}/${task.input.id}/verification-runtime`, true);
    try {
      const ready = await materializeVerificationRuntime(prepared, benchmark, stageSignal, operation.activity);
      stageSignal.throwIfAborted();
      operation.finish();
      return ready;
    } catch (error) { operation.finish(signal.aborted ? "cancelled" : "failed"); throw error; }
    finally {
      if (timing) timing.phaseDurationMs.verifyEnvironment = (timing.phaseDurationMs.verifyEnvironment ?? 0) + performance.now() - started;
    }
  });
  return preparedTask;
};
