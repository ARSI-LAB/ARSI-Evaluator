import {mergeServers, type Servers} from "../solvers/capabilities.js";
import { gradeWorkspace, readWorkspaceHead } from "./patch-grading.js";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { checkedPath } from "../../../core/artifacts/artifacts.js";
import { publishArtifactDirectory, validateArtifactDirectory } from "../../../core/artifacts/directory-collection.js";
import { readCollectOutput } from "../../../core/artifacts/collect-output.js";
import type { HarnessBenchmark } from "../contracts/benchmark.js";
import type { AttemptStepResult } from "../contracts/result.js";
import type { RuntimePaths, Phase as HostPhase } from "../../../core/contracts/result.js";
type Phase = HostPhase | "solve" | "verify";
import type { PreparedTask } from "../contracts/task.js";
import { classifyError } from "../../../core/errors/classify.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { isErrorCode } from "../../../core/errors/registry.js";
import { VerificationError } from "../../../core/errors/verification-error.js";
import { readUsageCheckpoint, SolverFailureError, SolverTimeoutError } from "../../../runtimes/shared/model-usage.js";
import { bounded } from "../../../core/execution/bounded.js";
import { PhaseTimeoutError } from "../../../core/policies/phase-timeout.js";
import { assertSolveResult } from "../validation.js";
import { assertVerifyResult } from "../../shared/verdict.js";
import { assertJsonValue } from "../../../core/validation/input.js";
import type { AttemptResources, RecordAttemptFailure, RunAttemptStage } from "./attempt-resources.js";

function artifactName(spec: NonNullable<PreparedTask["transfer"]>): string {
  switch (spec.kind) {
    case "git-patch": return "model.patch";
    case "artifacts": return "artifacts.tar";
    default: return "workspace.tar";
  }
}

export type AttemptStep = ReturnType<typeof createAttemptStep>;

export function createAttemptStep(task: PreparedTask) {
  if (task.artifactDirectory) {
    validateArtifactDirectory(task.artifactDirectory);
    if (task.transfer || task.artifactCollection) throw new TypeError("Use one artifact collection format per step");
  }
  return { task, solveStarted: false, exported: false, transitioned: false, collected: false };
}

export type StepContext = {
  recorder?: import("../evidence/recorder.js").HarnessRecorder;
  benchmark: HarnessBenchmark;
  resources: AttemptResources;
  record: import("./execute.js").HarnessDraft;
  host: import("../../../core/contracts/protocol.js").ProtocolContext;
  paths: RuntimePaths;
  stage: RunAttemptStage;
  failure: RecordAttemptFailure;
  prepareEnvironment: <T>(purpose: "solve" | "verify", task: PreparedTask, work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  taskSignal: AbortSignal;
  scoreAfterSolveTimeout: boolean;
  dependenciesReady: boolean;
};

export function startAttemptStep(
  { task }: AttemptStep, evidence: StepContext["host"]["evidence"], name?: string,
): AttemptStepResult | undefined {
  // The next step clears the shared output folders. Each step owns its archived copy.
  const stepPath = name === undefined ? "" : `steps/${name}`;
  const prefix = stepPath ? stepPath + "/" : "";
  if (stepPath) {
    evidence.register(prefix + "result.json", { kind: "step-result", group: "steps", stage: name!, format: "json", required: true });
    evidence.trajectory(prefix + "agent/trajectory.json", prefix + "agent/session.jsonl", { stage: name!, required: false });
    evidence.artifacts(prefix + "artifacts");
    evidence.artifacts(prefix + "logs/artifacts");
  }
  const spec = task.transfer ?? task.artifactCollection;
  if (spec) evidence.require(prefix + "artifacts/" + artifactName(spec));
  if (name === undefined) return;
  const startedAt = new Date().toISOString();
  return { name, solve: null, verdict: null, errors: [], startedAt, finishedAt: startedAt, evidencePath: stepPath };
}

async function exportStep(
  step: AttemptStep, context: StepContext, spec: NonNullable<PreparedTask["transfer"]>, phase: "transfer" | "collect", signal: AbortSignal,
) {
  const { resources, paths, host } = context;
  const artifact = await resources.solveEnvironment.exportState(spec, join(paths.products, artifactName(spec)), signal);
  signal.throwIfAborted();
  step.exported = true;
  for (const warning of artifact.warnings ?? []) {
    if (!isErrorCode(warning.code)) throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Transfer warning uses an unregistered error code");
    host.warn({ phase, code: warning.code, message: warning.message });
  }
  return artifact;
}

async function collectDirectory(step: AttemptStep, context: StepContext, spec: NonNullable<PreparedTask["artifactDirectory"]>, signal: AbortSignal): Promise<void> {
  if (spec.source !== "solver") await publishArtifactDirectory(context.resources.solveEnvironment, context.paths.root, spec, signal);
  step.exported = true;
  for (const file of spec.requiredFiles) {
    const path = await checkedPath(context.paths.root, [spec.name, "outputs", file].join("/"));
    if (!(await lstat(path)).isFile()) throw new TypeError("Missing required artifact file: " + file);
  }
}

async function finishSolve(step: AttemptStep, context: StepContext, signal: AbortSignal): Promise<void> {
  const { task } = step;
  const { resources, stage, paths, host } = context;
  if (!task.patchGrading && task.verificationMode !== "shared" && !task.collect?.length) return;
  if (!step.transitioned) {
    await stage("transfer", active => resources.enterPrivateAccess(
      task.patchGrading || task.verificationMode === "shared" ? task.verificationNetwork : undefined, active), signal);
    step.transitioned = true;
  }
  if (step.collected) return;
  step.collected = true;
  const session = resources.solveEnvironment;
  for (const [index, hook] of (task.collect ?? []).entries()) {
    await stage("collect", async active => {
      const hookSignal = AbortSignal.any([active, AbortSignal.timeout(Math.ceil(hook.timeoutSeconds * 1000))]);
      const command = { ...hook, input: null };
      const service = hook.service && hook.service !== "main" ? hook.service : undefined;
      if (service && !session.startService) throw new Error(`Environment cannot collect from service ${service}`);
      const handle = service ? await session.startService!(service, command, hookSignal) : await session.start(command, hookSignal);
      const logPath = `collect/${String(index + 1).padStart(3, "0")}`;
      const exit = await readCollectOutput(handle, join(paths.root, logPath), hookSignal, host.redactText);
      if (exit.code !== 0 || exit.signal !== null) {
        const stream = exit.stderr.trim() ? "stderr" : "stdout";
        const detail = exit[stream].trim().slice(-800);
        throw new Error(`Collect hook ${index + 1} (service=${hook.service ?? "main"}) failed: ${exit.code ?? exit.signal}; logs=${logPath}${detail ? `; ${stream}: ${detail}` : ""}`);
      }
    }, signal);
  }
}

export async function runAttemptStep(
  step: AttemptStep, context: StepContext, multiStep: boolean, benchmarkStep?: string,
): Promise<void> {
  const { task } = step;
  const { benchmark, resources, record, stage, failure, prepareEnvironment, paths, taskSignal, dependenciesReady, host } = context;
  const { key } = record;
  const beforeSolve = task.patchGrading
    ? await stage("collect", signal => readWorkspaceHead(resources.solveEnvironment, signal)) : undefined;
  step.solveStarted = true;
  host.evidence.trajectory("agent/trajectory.json", "agent/session.jsonl", { primary: true });
  const directory = task.artifactDirectory;
  if (directory) {
    const outputs = directory.name + "/outputs";
    host.evidence.artifacts(outputs);
    host.evidence.require(...directory.requiredFiles.map(file => outputs + "/" + file));
  }
  try {
    record.solve = await stage("solve", async (signal, activity, remainingMs) => {
      const input = { id: task.input.id, prompt: task.input.prompt,
        ...(task.input.attachments === undefined ? {} : { attachments: structuredClone(task.input.attachments) }),
        ...(task.input.payload === undefined ? {} : { payload: structuredClone(task.input.payload) }),
        ...(task.input.skillsDirectories === undefined ? {} : { skillsDirectories: [...task.input.skillsDirectories] }),
        ...(task.input.mcpServers === undefined ? {} : { mcpServers: task.input.mcpServers.map(server => ({ name: server.name, transport: server.transport, url: server.url })) }) };
      const servers=host.options?.protocolOptions?.agentMcpServers as Servers|undefined;
      if(servers)input.mcpServers=mergeServers(input.mcpServers,servers);
      context.recorder?.handoff(input, benchmarkStep ?? null, task.input.mcpServers, host.options?.protocolOptions?.includeTaskAnswer === true);
      context.recorder?.stage("solving", benchmarkStep ?? null);
      const solved = await resources.solve(input, { key, paths, signal, remainingMs, prompt: input.prompt, activity,
        ...(context.recorder && { observeRuntime: context.recorder.observer(benchmarkStep ?? null) }),
        ...(host.observeModelRequest && { observeModelRequest: host.observeModelRequest }), warning: warning => {
        if (!resources.acceptingResources) return;
        if (!isErrorCode(warning.code)) throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Solver warning uses an unregistered error code");
        host.warn({ phase: "execute", stage: "solve", code: warning.code, message: warning.message });
      } }).catch((error: unknown) => {
        // A stage deadline can end the foreground wait before the solver drains its pipes.
        // Capture the partial result inside the tracked operation, before awaitOperations resolves.
        if (error instanceof SolverTimeoutError || error instanceof SolverFailureError) {
          assertSolveResult(error.partial);
          record.solve = error.partial;
        }
        throw error;
      });
      try { assertSolveResult(solved); }
      catch (cause) { throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Solver returned a malformed result", {}, { cause }); }
      return solved;
    });
  } catch (error) {
    if (taskSignal.aborted) throw error;
    const cancellation = error instanceof PhaseTimeoutError ? "agent" : undefined;
    if (cancellation === undefined && classifyError(error, { phase: "execute", service: "model" }).code !== "SOLVER_AGENT_TIMEOUT") throw error;
    if (!context.scoreAfterSolveTimeout) {
      // The stage timer may have won the race against the solver's partial
      // result. Bound the drain even when no verifier needs the workspace.
      const drain = AbortSignal.any([taskSignal, AbortSignal.timeout(host.options.cleanupTimeoutMs)]);
      try { await bounded(() => resources.waitForPending(), drain); }
      catch (cause) { if (!drain.aborted) throw cause; }
      throw error;
    }
    // The benchmark can still verify the workspace under its independent budget.
    failure("solve", error, undefined, "", cancellation, "observed");
    // Wait until the solver stops writing before grading its workspace.
    await resources.waitForPending();
    if (!record.solve) {
      const checkpoint = await readUsageCheckpoint(paths.root);
      record.solve = { finalText: "", observations: { incomplete: true },
        usage: checkpoint?.usage ?? { inputTokens: null, outputTokens: null, totalTokens: null } };
    }
  }

  context.recorder?.stage("awaiting_verification", benchmarkStep ?? null);
  await finishSolve(step, context, taskSignal);
  if (beforeSolve !== undefined) return gradeWorkspace(task, context, beforeSolve);
  const shared = task.verificationMode === "shared";
  if (!shared && (resources.canQuiesceSolve || dependenciesReady)) await stage("transfer", signal => resources.quiesceSolve(signal));
  let verifier = shared ? resources.shareSolveWithVerification() : null;
  const snapshot = task.artifactCollection;
  if (directory) await stage("collect", signal => collectDirectory(step, context, directory, signal));
  if (snapshot) await stage("collect", signal => exportStep(step, context, snapshot, "collect", signal));
  const transfer = task.transfer;
  const transferred = transfer ? await stage("transfer", signal => exportStep(step, context, transfer, "transfer", signal)) : null;
  if (!multiStep && !shared && resources.canQuiesceSolve) {
    await host.evidence.seal("artifacts");
    await host.evidence.seal("agent");
  }
  if (!multiStep && !shared && resources.canQuiesceSolve) await stage("cleanup", signal => resources.releaseSolveEnvironment(signal));
  const verifyEnv = task.verifyEnv;
  if (verifyEnv) verifier = await prepareEnvironment("verify", task, signal =>
    stage("environment", (active, activity) => resources.openVerification(verifyEnv, active, activity), signal));
  if (transferred) {
    if (!verifier) throw new TypeError("File transfer requires a verification environment");
    const environment = verifier;
    await stage("transfer", signal => environment.restoreState(transferred, signal));
  }
  const privateVerifier = benchmark.verificationRuntime ? await stage("environment",
    (signal, activity) => resources.openPrivateVerifier(task, signal, activity)) : null;

  record.verdict = await stage("verify", async signal => {
    const verdict = await (privateVerifier ? privateVerifier.verify(record.solve!, verifier, signal)
      : benchmark.verify(task, record.solve!, verifier, signal)).catch(error => {
      if (error instanceof VerificationError && resources.acceptingResources) {
        assertJsonValue(error.evidence, "verification failure evidence");
        record.verdict = { passed: null, details: host.redact(error.evidence) };
      }
      throw error;
    });
    try { assertVerifyResult(verdict); }
    catch (cause) { throw new EvaluatorError("VERIFY_RESULT_INVALID", "Benchmark returned a malformed verdict", {}, { cause }); }
    return verdict;
  });
}

export async function recoverStepEvidence(step: AttemptStep, context: StepContext, cleanupSignal: AbortSignal): Promise<void> {
  const { task } = step;
  const { resources, stage, failure } = context;
  const evidenceSpec = task.transfer ?? task.artifactCollection;
  const directory = step.solveStarted ? task.artifactDirectory : undefined;
  if (!resources.hasSolveEnvironment || step.exported || (!evidenceSpec && !directory && !task.collect?.length)) return;
  try {
    await stage("collect", async signal => {
      // Stop any cancelled writer before invoking hooks or taking a snapshot.
      await resources.waitForPending();
      signal.throwIfAborted();
      if (step.solveStarted) {
        try { await finishSolve(step, context, signal); }
        catch (error) {
          if (resources.acceptingResources) failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE", "Before evidence collection: ");
        }
      }
      if (!evidenceSpec && !directory) return;
      // A failed hook must not discard files already written to the workspace.
      signal.throwIfAborted();
      await resources.quiesceSolve(signal);
      signal.throwIfAborted();
      if (evidenceSpec) await exportStep(step, context, evidenceSpec, "collect", signal);
      else if (directory) await collectDirectory(step, context, directory, signal);
    }, cleanupSignal);
  } catch (error) {
    failure("collect", error, "ARTIFACT_COLLECTION_INCOMPLETE");
  }
}
