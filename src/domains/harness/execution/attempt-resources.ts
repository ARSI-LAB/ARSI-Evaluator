import { executionAccess, privateAccess } from "../../../core/validation/environment-access.js";
import type { HarnessBenchmark } from "../contracts/benchmark.js";
import type { Solver } from "../contracts/solver.js";
import type { ProtocolContext } from "../../../core/contracts/protocol.js";
import type { StageContext } from "../../../core/contracts/protocol.js";
import type { ResourceLease } from "../../../core/contracts/resources.js";
import type { ActivityListener } from "../../../core/contracts/activity.js";
import type { EnvironmentSession, EnvironmentSpec, RuntimeInstallation } from "../../../core/contracts/environment.js";
import type { RuntimePaths, Phase as HostPhase } from "../../../core/contracts/result.js";
type Phase = HostPhase | "solve" | "verify";
import type { PreparedSolver } from "../contracts/solver.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import type { PreparedTask, PublicTask } from "../contracts/task.js";
import type { VerificationRuntimeSession } from "../contracts/verification-runtime.js";
import { classifyError, type ErrorContext } from "../../../core/errors/classify.js";
import type { ErrorCode } from "../../../core/errors/registry.js";
import { assertJsonValue } from "../../../core/validation/input.js";
import { attachmentModalities, parseTaskAttachments } from "../../../core/validation/multimodal.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";

export type RunAttemptStage = <T>(
  phase: Phase,
  work: (signal: AbortSignal, activity: ActivityListener, remainingMs: () => number) => Promise<T>,
  parentSignal?: AbortSignal,
) => Promise<T>;

export type RecordAttemptFailure = (
  phase: Phase, error: unknown, fallback?: ErrorCode, context?: string, cancellation?: ErrorContext["cancellation"],
  effect?: "observed" | "failed" | "timed-out",
) => void;



function privateActivity(activity: ActivityListener): ActivityListener {
  return event => activity({ activity: event.activity ?? true });
}

export class AttemptResources {
  private solverStage: StageContext | undefined;
  private verificationStage: StageContext | undefined;
  private environmentLease?: ResourceLease<EnvironmentSession>;
  private solveSession: EnvironmentSession | undefined;
  private solverHandle: PreparedSolver | undefined;


  constructor(
    private readonly components: { environment: ProtocolContext["environment"]; benchmark: HarnessBenchmark; executor: Solver },
    private readonly context: ProtocolContext,
    private readonly paths: RuntimePaths,
    private readonly dependenciesReady: boolean,
    private readonly failure: RecordAttemptFailure,
    private readonly observeRuntime?: (event: import("../../../core/contracts/task.js").JsonValue) => void,
  ) {}

  get hasSolveEnvironment(): boolean { return this.solveSession !== undefined; }
  get canQuiesceSolve(): boolean { return this.solveSession?.quiesce !== undefined; }
  get acceptingResources(): boolean { return !this.context.cleanupSignal.aborted; }

  get solveEnvironment(): EnvironmentSession {
    if (!this.solveSession) throw new Error("Solve environment is unavailable");
    return this.solveSession;
  }

  waitForPending() { return this.context.awaitOperations(); }

  async prepareSolver(signal: AbortSignal, activity: ActivityListener): Promise<void> {
    const solver = this.components.executor;
    const stage = this.solverStage = this.context.openStage({ id: "solve" });
    if (!solver.prepare) return;
    const lease = await stage.resources.acquire({
      ownership: "owned", key: "solver",
      create: () => solver.prepare!(this.solveEnvironment, { key: this.context.identity, paths: this.paths, signal, activity,
        ...(this.observeRuntime && { observeRuntime: this.observeRuntime }) }),
      cleanup: { release: async (handle, active) => handle.dispose?.(active.signal) },
    });
    this.solverHandle = lease.value;
  }

  async openSolve(spec: EnvironmentSpec, installation: RuntimeInstallation | undefined, signal: AbortSignal, activity: ActivityListener): Promise<void> {
    const environmentSpec = this.dependenciesReady ? spec : {
      ...spec,
      runtime: [...spec.runtime, ...this.components.executor.requirements()],
      ...(installation === undefined ? {} : { installation }),
    };
    this.environmentLease = await this.context.environments.acquire({
      stage: "solve", access: executionAccess, spec: environmentSpec, signal, activity,
    });
    this.solveSession = this.environmentLease.value;
    signal.throwIfAborted();
  }

  openVerification(spec: EnvironmentSpec, signal: AbortSignal, activity: ActivityListener): Promise<EnvironmentSession> {
    const scope = this.verificationStage ??= this.context.openStage({ id: "verify" });
    return this.context.environments.acquire({ stage: "verify", access: privateAccess, spec, scope, signal,
      activity: privateActivity(activity) }).then(lease => lease.value);
  }

  shareSolveWithVerification(): EnvironmentSession {
    const session = this.solveEnvironment;
    this.context.environments.observe("verify", session.metadata);
    return session;
  }

  async openPrivateVerifier(task: PreparedTask, signal: AbortSignal, activity: ActivityListener): Promise<VerificationRuntimeSession> {
    const runtime = this.components.benchmark.verificationRuntime;
    if (!runtime || task.verificationRuntime === undefined) throw new Error("Missing verification runtime receipt");
    const receipt = task.verificationRuntime;
    const scope = this.verificationStage ??= this.context.openStage({ id: "verify" });
    const { value: handle } = await scope.resources.acquire({
      ownership: "owned", key: "verifier",
      create: () => runtime.prepare(task, receipt,
      { key: this.context.identity, paths: this.paths, signal, activity: privateActivity(activity) }).catch(error => {
      if (signal.aborted && !this.context.signal.aborted &&
        ["CLEANUP_TIMEOUT", "CLEANUP_FAILED"].includes(classifyError(error, { phase: "environment" }).code))
        this.failure("cleanup", error, "CLEANUP_TIMEOUT", "Verification runtime allocation: ");
      throw error;
      }),
      cleanup: { release: async (session, active) => session.dispose?.(active.signal) },
    });
    {
      assertJsonValue(handle.metadata, "verification runtime metadata");
      this.context.environments.observe("verificationRuntime", handle.metadata);
    }
    return handle;
  }

  async solve(input: PublicTask, context: AttemptContext) {
    const executor = this.components.executor;
    const handle = this.solverHandle;
    if (input.attachments !== undefined) {
      let attachments;
      try { attachments = parseTaskAttachments(input.attachments); }
      catch (cause) { throw new EvaluatorError("TASK_DATA_INVALID", `Task ${input.id}: invalid attachments`, {}, { cause }); }
      const supported = handle?.inputModalities ?? executor.inputModalities ?? ["text"];
      const missing = attachmentModalities(attachments).filter(kind => !supported.includes(kind));
      if (missing.length) throw new EvaluatorError("BENCHMARK_UNSUPPORTED", `Task ${input.id}: solver does not support ${missing.join(", ")} input`);
    }
    return handle ? handle.solve(input, context) : executor.solve(input, this.solveEnvironment, context);
  }

  private async releaseSolver(_signal: AbortSignal): Promise<void> {
    await this.solverStage?.close();
    this.solverStage = undefined;
    this.solverHandle = undefined;
  }

  async enterPrivateAccess(network: EnvironmentSpec["network"], signal: AbortSignal): Promise<void> {
    await this.releaseSolver(signal);
    signal.throwIfAborted();
    const session = this.solveEnvironment;
    if (!session.enterPrivateAccess) throw new Error("Environment does not support verification phase transitions");
    await session.enterPrivateAccess(network, signal);
  }

  async quiesceSolve(signal: AbortSignal): Promise<void> {
    await this.releaseSolver(signal);
    signal.throwIfAborted();
    const session = this.solveEnvironment;
    if (this.dependenciesReady && !session.quiesce) throw new Error("Batch execution requires EnvironmentSession.quiesce()");
    await session.quiesce?.(signal);
  }

  releaseSolveEnvironment(signal: AbortSignal): Promise<void> {
    return this.environmentLease?.release() ?? Promise.resolve();
  }

  async finishStep(signal: AbortSignal): Promise<void> {
    await this.verificationStage?.close();
    this.verificationStage = undefined;
    await this.releaseSolver(signal);
    signal.throwIfAborted();
    await this.solveEnvironment.quiesce?.(signal);
  }

  async returnToSolve(spec: EnvironmentSpec, signal: AbortSignal, activity: ActivityListener): Promise<void> {
    const session = this.solveEnvironment;
    if (!session.resumePublicAccess) throw new Error("Environment does not support returning to the solve phase");
    await session.resumePublicAccess(spec.network, signal, spec.executionUsers);
    signal.throwIfAborted();
    await this.prepareSolver(signal, activity);
  }

}
