import type { EffectiveConfig } from "./config.js";
import type { ActivityListener } from "./activity.js";
import type { Environment, EnvironmentSession, EnvironmentSpec } from "./environment.js";
import type { Assessment, AttemptKey, RuntimePaths, ExecutionFacts, Failure, Phase, ResultSnapshot, Warning } from "./result.js";
import type { EvaluationUnit, JsonValue, SourceLock } from "./task.js";
import type { BenchmarkRunPlan } from "./benchmark.js";
import type { ComponentContract, RuntimeComponent } from "./component.js";
import type { ProgressListener } from "../progress/progress.js";
import type { ErrorCode } from "../errors/registry.js";
import type { ErrorContext } from "../errors/classify.js";
import type { ResourceDeclaration, ResourceScopeManager } from "./resources.js";

export type PreparedUnit = { id: string };

export interface UnitSource<T extends PreparedUnit = PreparedUnit> {
  validateRun?(config: EffectiveConfig): void;
  readonly validateSourceOnCompletedResume?: boolean;
  resolveSource(previous: SourceLock | null, signal: AbortSignal, activity?: ActivityListener): Promise<SourceLock>;
  enumerate(source: SourceLock, signal: AbortSignal, activity?: ActivityListener): AsyncIterable<EvaluationUnit>;
  prepare(ref: EvaluationUnit, source: SourceLock, signal: AbortSignal, activity?: ActivityListener): Promise<T>;
  planRun?(refs: EvaluationUnit[], source: SourceLock, signal: AbortSignal, activity?: ActivityListener): Promise<BenchmarkRunPlan<T>>;
  validatePrerequisites?(ref: EvaluationUnit, snapshot: () => Promise<ResultSnapshot>): Promise<void>;
}

export type ProtocolIdentity = {
  name: string;
  version: string;
  resultSchema: string;
  resultVersion: number;
  /** Shared resource declarations, in exclusive lock order. */
  resourceDigest?: string;
  layoutVersion: number;
  root: string;
  liveTrajectory?: string;
  binaryAssessment?: boolean;
  recovery: "resume" | "single-run";
  subject: string;
};

export interface ResultCodec<R extends JsonValue = JsonValue> {
  readonly schema: string;
  readonly version: number;
  parse(value: unknown): R;
  /** Check consistency with persisted evidence without re-running the evaluation. */
  validateAssessment?(value: R, assessment: Assessment, facts: Readonly<ExecutionFacts>): void;
}

export type StageIdentity = { id: string; sequence: number; parentId?: string };
export interface StageContext {
  identity: StageIdentity;
  signal: AbortSignal;
  resources: ResourceScopeManager;
  evidence: ProtocolContext["evidence"];
  activity: ProtocolContext["activity"];
  close(): Promise<void>;
}

export interface ProtocolContext {
  observeModelRequest?: import("./observations.js").ModelObserver;
  /** Optional preview of public domain evidence. Never used for grading or recovery. */
  observeEvidence?(kind: string, change: JsonValue): void;
  openStage(definition: { id: string }): StageContext;
  runStage<T>(definition: { id: string }, execute: (stage: StageContext) => Promise<T>): Promise<T>;
  readonly cleanupSignal: AbortSignal;
  awaitOperations(): Promise<void>;
  readonly referenceOrigins?: Readonly<Record<string, string>>;
  readonly identity: Readonly<AttemptKey>;
  readonly signal: AbortSignal;
  /** Remaining unit budget, excluding cleanup. */
  remainingMs?(): number;
  /** A copy of the host's unit timeout, for attaching to the interrupted operation. */
  readonly deadlineFailure?: Failure | undefined;
  readonly unit: EvaluationUnit;
  readonly source: SourceLock;
  readonly prepared: boolean;
  readonly paths: Readonly<RuntimePaths>;
  readonly benchmark: UnitSource;
  readonly environment: Environment;
  readonly options: {
    cleanupTimeoutMs: number;
    protocolOptions?: Readonly<Record<string, JsonValue>>;
    preparationConcurrency?: number;
    environmentTimeoutSeconds?: number;
  };
  component<T>(slot: string, contract: ComponentContract<T>): T;
  activity<T>(name: string, work: (signal: AbortSignal, activity: ActivityListener) => Promise<T>,
    options?: { phase?: Phase; stage?: string; message?: string; signal?: AbortSignal }): Promise<T>;
  progress(message: string, phase?: string): void;
  environments: {
    acquire(request: {
      stage: string; access: import("./environment.js").EnvironmentAccess; spec: EnvironmentSpec;
      scope?: StageContext; signal?: AbortSignal; activity?: ActivityListener;
    }): Promise<import("./resources.js").ResourceLease<EnvironmentSession>>;
    observe(name: string, metadata: JsonValue): void;
  };
  resources: ResourceScopeManager;
  evidence: {
    write(path: string, data: string | Uint8Array): Promise<void>;
    require(...paths: string[]): void;
    register(path: string, description: import("./result.js").EvidenceDescription, directory?: boolean): void;
    trajectory(path: string, sessionPath: string, options?: { stage?: string; primary?: boolean; required?: boolean }): void;
    artifacts(prefix: string): void;
    /** Preserve partial observations on interruption. These cannot make a cancelled attempt valid. */
    seal(directory: string): Promise<void>;
    /** Optional in-memory diagnostic snapshot. A protocol may register one bounded JSON document. */
    diagnostic?(kind: string, capture: () => JsonValue): void;
    checkpoint(value: JsonValue): void;
    retain(value: JsonValue): void;
    /** Known usage may be reported during cleanup, until the host seals the record. */
    account(value: NonNullable<ExecutionFacts["accounting"]>): void;
  };
  warn(warning: Warning): void;
  failure(phase: Phase, error: unknown, fallback?: ErrorCode, prefix?: string, cancellation?: ErrorContext["cancellation"],
    effect?: "observed" | "failed" | "timed-out", diagnostic?: Pick<ErrorContext, "stage" | "service">): Failure;
  redactText(value: string): string;
  redact(value: JsonValue): JsonValue;
}

export interface EvaluationProtocol<T = unknown, R extends JsonValue = JsonValue> {
  readonly version: string;
  readonly codec: ResultCodec<R>;
  readonly layoutVersion: number;
  readonly root: string;
  readonly liveTrajectory?: string;
  /** False for measurement-only protocols, including runs with no completed units. */
  readonly binaryAssessment?: boolean;
  /** Only explicitly public settings belong in comparisons. */
  comparisonSettings?(config: EffectiveConfig): Record<string, number | boolean | null>;
  readonly outputs?: { execution: string; validation: string; products: string };
  /** The host enforces network failure, cleanup, cancellation and recovery eligibility first. */
  readonly networkRetry?: {
    maxRetries: number;
    eligible(record: Readonly<import("./result.js").AttemptRecord>): boolean;
    message?: string;
  };
  readonly resources?: readonly ResourceDeclaration[];
  readonly metricFiles?: readonly string[];
  evidenceName?(unit: EvaluationUnit): string;
  recovery(config: EffectiveConfig): ProtocolIdentity["recovery"];
  subject(config: EffectiveConfig): string;
  validate?(config: EffectiveConfig, benchmark: UnitSource): void;
  parseTask(value: unknown): T;
  execute(task: T, context: ProtocolContext): Promise<unknown>;
  deadline?(phase: Phase, stage?: string): {
    code: ErrorCode;
    result?: R;
    /** Enrich a scored timeout after cleanup. The host keeps the original assessment. */
    withEvidence?(retained: R): R;
  } | undefined;
  incompleteEvidence?(facts: Readonly<ExecutionFacts>, missing: Readonly<import("./result.js").FileManifest["missing"]>): "warning" | "error";
  assess(result: R, facts: Readonly<ExecutionFacts>): Assessment;
  /** Recover protocol-owned resources on the node that ran the attempts. */
  recover?(benchmark: UnitSource, keys: AttemptKey[], signal: AbortSignal, requireConfirmation: boolean): Promise<void>;
  /** Optional node-local dependency materialization for a planned unit. */
  materialize?(task: PreparedUnit, context: {
    environment: Environment;
    executor?: RuntimeComponent;
    benchmark: UnitSource;
    /** One budget for all preparation work for a purpose, including the wait for shared installation. */
    prepareEnvironment<T>(purpose: string, work: (signal: AbortSignal) => Promise<T>, declaredSeconds?: number): Promise<T>;
    installation(signal: AbortSignal): Promise<import("./environment.js").RuntimeInstallation | undefined>;
    onProgress?: ProgressListener;
    signal: AbortSignal;
    preparation: import("./preparation.js").UnitPreparationContext;
  }): Promise<PreparedUnit>;
}

export type Protocol = EvaluationProtocol;
