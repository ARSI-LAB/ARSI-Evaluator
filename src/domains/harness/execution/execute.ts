import { harnessOptions, type HarnessOptions } from "../configuration.js";
import { isHarnessBenchmark, solverContract } from "../contracts.js";
import type { ProtocolContext } from "../../../core/contracts/protocol.js";
import type { HarnessResult } from "../result.js";
import type { ExecutionFacts, Phase } from "../../../core/contracts/result.js";
import type { AttemptStepResult } from "../contracts/result.js";
import { collectAttemptAccounting } from "./attempt-accounting.js";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { PreparedTask } from "../contracts/task.js";
import { withPreparationTimeout, DEFAULT_PREPARATION_TIMEOUT_SECONDS } from "../../../core/preparation/preparation-timeout.js";
import { materializeVerificationRuntime } from "./verification-runtime.js";
import { archiveStep, clearStepOutputs, combineStepTrajectories, sumStepSolves } from "./step-evidence.js";
import { classifyError } from "../../../core/errors/classify.js";
import { VerificationError } from "../../../core/errors/verification-error.js";
import { PhaseTimeoutError } from "../../../core/policies/phase-timeout.js";
import { readCollectOutput } from "../../../core/artifacts/collect-output.js";
import { AttemptResources, type RecordAttemptFailure, type RunAttemptStage } from "./attempt-resources.js";
import { assertLockedAttachments } from "./attachments.js";
import { createAttemptStep, expectedStepArtifact, recoverStepEvidence, runAttemptStep, type AttemptStep } from "./run-attempt-step.js";

export type HarnessDraft = HarnessResult & Pick<ExecutionFacts, "key" | "errors" | "startedAt" | "accounting">;

class UnsupportedRuntimeInstallationError extends Error {
  readonly code = "ENV_RUNTIME_INSTALL_FAILED";
  constructor() {
    super("The selected environment does not support solver runtime installation");
  }
}

export async function executeHarness(input: PreparedTask, host: ProtocolContext): Promise<HarnessResult> {
  const { benchmark, paths, source, prepared: dependenciesReady, options, signal: taskSignal } = host;
  if (!isHarnessBenchmark(benchmark)) throw new TypeError("Missing Harness verification");
  const components = { benchmark, environment: host.environment, executor: host.component("solver", solverContract) };
  const { cleanupTimeoutMs } = options;
  const record: HarnessDraft = {
    key: host.identity, startedAt: new Date().toISOString(), errors: [], solve: null, verdict: null,
  };
  const progress = (at: Phase, message: string) => host.progress(message, at);
  host.evidence.artifacts("artifacts");
  host.evidence.artifacts("logs/artifacts");
  const settled = Promise.withResolvers<void>();
  host.resources.defer(() => settled.promise);
  try {
    await runSteps(input, host, components, record, progress, paths, source, dependenciesReady, { ...options, ...harnessOptions(options.protocolOptions) }, taskSignal, cleanupTimeoutMs);
    const { key, errors, startedAt, accounting, ...result } = record;
    if (taskSignal.aborted) host.evidence.retain(result);
    else if (accounting) host.evidence.account(accounting);
    return result;
  } finally { settled.resolve(); }
}

async function runSteps(
  input: PreparedTask, host: ProtocolContext,
  components: { benchmark: import("../contracts/benchmark.js").HarnessBenchmark; environment: ProtocolContext["environment"];
    executor: import("../contracts/solver.js").Solver },
  record: HarnessDraft, progress: (at: Phase, message: string) => void,
  paths: ProtocolContext["paths"], source: ProtocolContext["source"], dependenciesReady: boolean,
  options: ProtocolContext["options"] & HarnessOptions, taskSignal: AbortSignal, cleanupTimeoutMs: number,
) {

  const preparationElapsedMs = { solve: 0, verify: 0 };
  let phase: Phase = "prepare";
  let prepared: PreparedTask | undefined;
  let multiTask: PreparedTask | undefined;
  let step: AttemptStep | undefined;
  let activeStep: AttemptStepResult | undefined;
  let stepErrorStart = 0;
  let stepArchived = false;
  const artifactDirectories: NonNullable<PreparedTask["artifactDirectory"]>[] = [];
  const failure: RecordAttemptFailure = (at, error, fallback, prefix, cancellation, effect) => {
    record.errors.push(host.failure(at, error, error instanceof VerificationError ? "VERIFY_RESULT_INVALID" : fallback, prefix, cancellation, effect));
  };
  const resources = new AttemptResources(components, host, paths, dependenciesReady, cleanupTimeoutMs, failure);
  const stage: RunAttemptStage = async (at, work, activeSignal = taskSignal) => {
    phase = at;
    const labels: Partial<Record<Phase, string>> = {
      prepare: "Preparing task", install: "Installing solver runtime", environment: "Preparing execution environment",
      solve: "Solving task", verify: "Verifying result", transfer: "Transferring workspace",
      collect: "Collecting execution artifacts", cleanup: "Releasing runtime resources",
    };
    let limit: number | undefined;
    if (at === "solve") limit = options.solveTimeoutSeconds ?? (step?.task ?? prepared)?.phaseTimeoutSeconds?.solve;
    else if (at === "verify") limit = options.verifyTimeoutSeconds ?? (step?.task ?? prepared)?.phaseTimeoutSeconds?.verify;
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) throw new TypeError("Invalid phase time limit");
    const phaseDeadline = limit === undefined ? null : AbortSignal.timeout(Math.ceil(limit * 1000));
    const stageSignal = phaseDeadline === null ? activeSignal : AbortSignal.any([activeSignal, phaseDeadline]);
    // Post-cancellation cleanup and evidence collection have their own, fresh budget.
    if (taskSignal.aborted && activeSignal !== taskSignal)
      return resources.runOperation(() => work(stageSignal, () => {}), stageSignal);
    try {
      return await host.stage(at, (active, activity) => resources.runOperation(() => work(active, activity), active),
        { phase: at, message: labels[at] ?? at, signal: stageSignal });
    } catch (error) {
      if (phaseDeadline?.aborted && !activeSignal.aborted) throw new PhaseTimeoutError(at);
      throw error;
    }
  };

  const prepareEnvironment = <T>(purpose: "solve" | "verify", task: PreparedTask, work: (signal: AbortSignal) => Promise<T>) => {
    if (dependenciesReady) return work(taskSignal);
    phase = "environment";
    const started = performance.now();
    return withPreparationTimeout(purpose,
      options.environmentTimeoutSeconds ?? task.preparationTimeoutSeconds?.[purpose] ?? DEFAULT_PREPARATION_TIMEOUT_SECONDS,
      options.preparationConcurrency ?? 1, taskSignal, work,
      timing => progress("environment", `${purpose} preparation timeout ${timing.timeoutSeconds}s (base ${timing.baseSeconds}s × ${timing.multiplier}; concurrency ${timing.concurrency})`), preparationElapsedMs[purpose])
      .finally(() => { preparationElapsedMs[purpose] += performance.now() - started; });
  };
  const stepContext = { benchmark: components.benchmark, resources, record, paths, stage, failure, prepareEnvironment,
    taskSignal, scoreAfterSolveTimeout: options.scoreAfterSolveTimeout !== false, dependenciesReady,
    host };
  try {
    prepared = input;
    assertLockedAttachments(prepared, source);
    if (!dependenciesReady && components.benchmark.verificationRuntime)
      prepared = await prepareEnvironment("verify", prepared, preparationSignal =>
        stage("environment", (active, activity) => materializeVerificationRuntime(prepared!, components.benchmark, active, activity), preparationSignal));
    if (dependenciesReady && components.benchmark.verificationRuntime && prepared.verificationRuntime === undefined)
      throw new Error("Prepared task lacks its verification runtime receipt");
    if (prepared.steps) {
      if (!components.benchmark.evaluateSteps) throw new Error("Multi-step Benchmark must implement evaluateSteps()");
      const names = prepared.steps.map(step => step.name);
      if (!names.length || new Set(names).size !== names.length || names.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(name)) ||
        prepared.steps.some(step => step.task.steps || step.task.input.id !== host.identity.taskId)) throw new TypeError("Invalid prepared steps");
      const directories = prepared.steps.flatMap(({ task }) => task.artifactDirectory ? [task.artifactDirectory.name] : []);
      if (new Set(directories).size !== directories.length) throw new TypeError("Steps must own distinct artifact directories");
      multiTask = prepared;
      record.steps = [];
    }
    if (prepared.transfer && prepared.verifyEnv === null)
      throw new TypeError("File transfer requires a verification environment");
    if (prepared.verificationMode === "separate" && prepared.verifyEnv === null)
      throw new TypeError("Separate verification requires a verification environment");
    if (prepared.verificationMode === "shared" && (prepared.verifyEnv !== null || prepared.transfer !== null))
      throw new TypeError("Shared verification must reuse the solve environment without state transfer");
    if (prepared.artifactCollection && prepared.transfer)
      throw new TypeError("Use one declared artifact snapshot or environment transfer");
    step = createAttemptStep(prepared);
    const solverEnvironment = prepared.solveEnv;
    await prepareEnvironment("solve", prepared, async preparationSignal => {
      const installation = !dependenciesReady && components.executor.runtimeInstallation
        ? await stage("install", async (stageSignal, activity) => {
            const described = await components.executor.runtimeInstallation!(stageSignal);
            stageSignal.throwIfAborted();
            if (components.environment.supportsRuntimeInstallation !== true)
              throw new UnsupportedRuntimeInstallationError();
            await components.environment.installRuntime?.(described, stageSignal, solverEnvironment, activity);
            return described;
          }, preparationSignal)
        : undefined;
      await stage("environment", (active, activity) => resources.openSolve(solverEnvironment, installation, active, activity), preparationSignal);
    });
    for (const [index, descriptor] of (multiTask?.steps ?? [{ name: "", task: prepared }]).entries()) {
      if (multiTask) {
        const task = { ...descriptor.task, solveEnv: { ...multiTask.solveEnv, network: descriptor.task.solveEnv.network ?? "bridge",
          ...(descriptor.task.solveEnv.executionUsers ? { executionUsers: descriptor.task.solveEnv.executionUsers } : {}) },
          ...(index === 0 && multiTask.verificationRuntime !== undefined ? { verificationRuntime: multiTask.verificationRuntime } : {}) };
        step = createAttemptStep(task);
        stepErrorStart = record.errors.length;
        stepArchived = false;
        activeStep = { name: descriptor.name, solve: null, verdict: null, errors: [], startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(), evidencePath: `steps/${descriptor.name}` };
        record.solve = null;
        record.verdict = null;
        progress("prepare", `Starting step ${index + 1}/${multiTask.steps!.length}: ${descriptor.name}`);
        if (index > 0) {
          await stage("transfer", async (active, activity) => {
            await clearStepOutputs(paths.root);
            active.throwIfAborted();
            await resources.returnToSolve(task.solveEnv, active, activity);
          });
          if (components.benchmark.verificationRuntime)
            step.task = await prepareEnvironment("verify", task, active => materializeVerificationRuntime(task, components.benchmark, active));
        }
        if ("workdirFiles" in descriptor && descriptor.workdirFiles) {
          const { workdirFiles, setupScript } = descriptor;
          await stage("prepare", async active => {
            const session = resources.solveEnvironment;
            await session.upload(workdirFiles, session.workdir, active);
            if (!setupScript) return;
            active.throwIfAborted();
            const handle = await session.start({ executable: "bash", args: ["setup.sh"], cwd: session.workdir, env: {}, input: null }, active);
            const exit = await readCollectOutput(handle, join(paths.root, "collect/setup"), active, host.redactText);
            if (exit.code !== 0 || exit.signal !== null) throw new Error(`Step ${descriptor.name} setup.sh failed: ${exit.code ?? exit.signal}`);
          });
        }
      }
      if (step.task.artifactDirectory) artifactDirectories.push(step.task.artifactDirectory);
      await runAttemptStep(step, stepContext, multiTask !== undefined);
      if (multiTask && activeStep) {
        activeStep.solve = record.solve;
        activeStep.verdict = record.verdict;
        activeStep.errors = record.errors.slice(stepErrorStart);
        activeStep.finishedAt = new Date().toISOString();
        record.steps!.push(activeStep);
        await stage("cleanup", active => resources.finishStep(active));
        await stage("collect", () => archiveStep(paths.root, record, activeStep!));
        stepArchived = true;
        activeStep = undefined;
        const decision = await stage("verify", async () => components.benchmark.evaluateSteps!(multiTask!, record.steps!));
        record.verdict = decision.verdict;
        if (!decision.continue) break;
      }
    }
  } catch (error) {
    if (!taskSignal.aborted) {
      const agentDeadline = (phase as Phase) === "solve" && classifyError(error, { phase }).code === "SOLVER_AGENT_TIMEOUT";
      failure(phase, error, undefined, "", agentDeadline ? "agent" : undefined, agentDeadline ? "timed-out" : "failed");
    }
  } finally {
    const cleanupSignal = AbortSignal.timeout(cleanupTimeoutMs);
    if (step) await recoverStepEvidence(step, stepContext, cleanupSignal);
    await resources.close(stage, cleanupSignal);
  }
  if (multiTask && record.steps) {
    if (activeStep) {
      activeStep.solve = record.solve;
      activeStep.verdict = record.verdict;
      activeStep.errors = record.errors.slice(stepErrorStart);
      activeStep.finishedAt = new Date().toISOString();
      if (!record.steps.some(step => step.name === activeStep!.name)) record.steps.push(activeStep);
      if (!stepArchived) await archiveStep(paths.root, record, activeStep).catch(error => failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE"));
    }
    if (record.steps.length) {
      record.solve = sumStepSolves(record.steps);
      await combineStepTrajectories(paths.root, record).catch(error => failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE"));
    } else delete record.steps;
  }
  if (!taskSignal.aborted) {
    const artifactName = step ? expectedStepArtifact(step) : null;
    if (resources.hasSolveEnvironment && artifactName !== null) host.evidence.require("artifacts/" + artifactName);
    for (const spec of artifactDirectories) {
      host.evidence.artifacts(spec.name + "/outputs");
      host.evidence.require(...spec.requiredFiles.map(file => [spec.name, "outputs", file].join("/")));
    }
  }
  const lastTask = step?.task ?? prepared;
  if (options.includeTaskAnswer === true && lastTask) {
    const answer = components.benchmark.discloseAnswer?.(lastTask);
    record.task = answer === null || answer === undefined ? { prompt: lastTask.input.prompt } : { prompt: lastTask.input.prompt, answer };
  }
  if (lastTask?.input.attachments) record.inputAttachments = structuredClone(lastTask.input.attachments);
  await collectAttemptAccounting(paths.root, record);
}
