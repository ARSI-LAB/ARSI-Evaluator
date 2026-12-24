import type { JsonValue, SourceLock } from "./task.js";
import type { RuntimeProvenance } from "./component.js";
import type { EnvironmentPreparationTimings } from "./environment.js";
import type { ErrorMetadata } from "./errors.js";
import type { ErrorCode } from "../errors/registry.js";

export type RunPluginEntry = {
  id: string;
  name: string;
  /** When present, resolve the entry from the installed Evaluator package. */
  bundledVersion?: string;
};

export type TokenCounts = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  costUsd?: number | null;
};

export type Usage = TokenCounts & { modelUsage?: Record<string, TokenCounts> };

export type AttemptKey = {
  runId: string;
  unitId: string;
  attemptId: string;
};

export type AttemptPaths = { root: string };

export type RuntimePaths = {
  verifyMounts?: boolean;
  root: string;
  execution: string;
  validation: string;
  products: string;
};

export const phases = ["prepare", "install", "environment", "execute", "transfer", "collect", "cleanup", "store"] as const;
export type Phase = typeof phases[number];
export function isPhase(name: string): name is Phase { return phases.some(p => p === name); }

export type Failure = {
  phase: Phase;
  stage?: string;
  code: ErrorCode;
  message: string;
} & ErrorMetadata;

/** Nonfatal diagnostics have no retry or dispatch policy. */
export type Warning = Pick<Failure, "phase" | "stage" | "code" | "message">;

export type CollectionStatus = "complete" | "partial" | "missing" | "not-produced";
export type Collection = {
  status: CollectionStatus;
  groups: Record<string, { status: CollectionStatus; expected: number; collected: number; missing: number; incomplete: number }>;
};

export type Assessment =
  | { status: "valid"; passed?: boolean; score?: number; reason?: string }
  | { status: "invalid" | "unavailable"; reason: string };

export type DomainResult = {
  schema: string;
  version: number;
  payload: JsonValue;
};

export type MeterObservation = {
  id: string;
  value: number | null;
  unit: string;
  source: string;
  stage?: string;
  complete: boolean;
};

export type ExecutionFacts = {
  key: AttemptKey;
  executionStatus: "completed" | "timed-out" | "failed" | "cancelled";
  cleanup?: { budgetMs: number; completed: number; issues: import("./resources.js").CleanupEvent[]; quarantine?: string };
  cleanupStatus: "cleaned" | "unconfirmed";
  stages?: { name: string; sequence?: number; durationMs: number }[];
  accounting?: { observations: MeterObservation[]; complete: boolean; modelUsage?: Record<string, TokenCounts> };
  errors: Failure[];
  warnings?: Warning[];
  collection: Collection;
  trajectory?: string;
  environments: Record<string, JsonValue>;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  phaseDurationMs: Partial<Record<Phase, number>>;
  stageDurationMs?: Record<string, number>;
  readiness?: { roundId: string; readyAt: string; queueDurationMs: number };
};

/** The host owns facts. A protocol contributes a conclusion and a versioned payload. */
export type AttemptRecord = ExecutionFacts & {
  schemaVersion: 4;
  assessment: Assessment;
  result?: DomainResult;
};

export type EvidenceDescription = {
  kind: string;
  group?: string;
  stage?: string;
  format?: string;
  required?: boolean;
  sessionPath?: string;
  primary?: boolean;
};

export type FileEntry = Partial<EvidenceDescription> & {
  path: string;
  size: number;
  sha256: string;
};

export type FileManifest = {
  schemaVersion: 3;
  files: FileEntry[];
  missing: (Partial<EvidenceDescription> & { path: string; reason: string })[];
  /** Small optional request evidence. Size and digest cover the compressed bytes before Base64. */
  inlineObservations?: { format: "jsonl+deflate-raw+base64"; size: number; sha256: string; data: string };
};

export type RecoveryProof = {
  key: AttemptKey;
  providers: string[];
  resources: { provider: string; resourceId: string; targetDigest: string }[];
  nodeId?: string;
  hostname?: string;
};

export type RemoteAttemptState = {
  key: AttemptKey;
  nodeId: string | null;
  hostname: string | null;
  state: "queued" | "running" | "uploading" | "collected" | "uncollected" | "quarantined";
  transferId: string | null;
  receipt: string | null;
  message: string | null;
};
export type RemoteAttemptUpdate = Pick<RemoteAttemptState, "key" | "state"> &
  Partial<Omit<RemoteAttemptState, "key" | "state">>;

/** Actual evaluator implementation and host runtime that produced a run. */
export type RunIdentity = {
  evaluator: { name: string; version: string };
  runtime: { node: string; platform: string; arch: string };
};

export type UnitEntry = {
  id: string;
  directory: string;
  dimensions: JsonValue;
};

export type RunManifest = {
  protocol: import("./protocol.js").ProtocolIdentity;
  requestedMetrics?: string[];
  schemaVersion: 4;
  /** Dependency planning is orthogonal to the persisted schema version. */
  preparationKind: "planned" | "on-demand";
  preparationRounds?: PreparationRound[];
  runId: string;
  source: SourceLock | null;
  failure?: Failure | null;
  initializationFailures?: Failure[];
  resourceRecoveries?: { at: string; attempts: AttemptKey[]; proofs?: RecoveryProof[]; status: "confirmed" | "unconfirmed" }[];
  units: UnitEntry[];
  configFingerprint: string;
  /** Credential-free runtime selections for human-readable reporting. */
  configSummary?: JsonValue;
  /** Evaluator package and runtime identity for downstream measurement conditions. */
  identity?: RunIdentity;
  runtimeProvenance?: RuntimeProvenance;
  executorRuntime?: { slot: string; name: string; digest: string; entry: string };
  pluginVersions: Record<string, string>;
  /** Coordination diagnostics; uncollected work has no fabricated score. */
  remoteAttempts?: RemoteAttemptState[];
  /** Patch source metadata for offline reporting; never required by a worker. */
  pluginRuntime?: {
    configDirectory: string;
    /** Absolute patch file path used for offline plugin reloads on this host. */
    patchPath?: string;
    /** Original Ray Jobs coordinator paths when the downloaded run was localized. */
    coordinatorConfigDirectory?: string;
    coordinatorPatchPath?: string;
    entries: RunPluginEntry[];
    reportingProviders?: Record<string, string>;
    /** Activated extensions and credential-free options, restored for resume/retry. */
    plugins?: import("./plugin-extension.js").PluginActivation[];
  };
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  status: "running" | "completed" | "cancelled" | "error";
};

export type PreparationStageTiming = {
  /** Active preparation time spent in earlier calls, excluding intervening execution. */
  elapsedMs?: number;
  baseSeconds: number;
  concurrency: number;
  multiplier: number;
  timeoutSeconds: number;
  startedAt: string;
  deadlineAt: string;
  finishedAt: string | null;
};

export type UnitPreparationTiming = {
  unitId: string;
  status: "queued" | "preparing" | "ready" | "error" | "cancelled";
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  queueDurationMs: number | null;
  durationMs: number | null;
  phaseDurationMs: Partial<Record<string, number>>;
  imagePhaseDurationMs?: Record<string, EnvironmentPreparationTimings>;
  environmentTimeouts?: Record<string, PreparationStageTiming>;
  error?: string;
  failure?: Failure;
};

export type PreparationRound = {
  timeoutPolicy: "unit-concurrency-v1";
  nodeConcurrency?: Record<string, number>;
  mode?: "batch" | "pipeline";
  concurrency?: number;
  lookahead?: number;
  units?: UnitPreparationTiming[];
  placements?: { unitId: string; nodeId: string; digest: string }[];
  id: string;
  unitIds: string[];
  policy: { version: string; source: string };
  budgetSeconds: number | null;
  startedAt: string;
  deadlineAt: string | null;
  finishedAt: string | null;
  status: "preparing" | "ready" | "error" | "cancelled";
  error?: string;
  failure?: Failure;
};

export type AttemptSummary = {
  key: AttemptKey;
  ordinal: number;
  allocatedAt: string;
  record: AttemptRecord | null;
};

export type ResultSnapshot = {
  run: RunManifest;
  records: AttemptRecord[];
  attemptHistory?: AttemptSummary[];
  pendingUnitIds: string[];
  digest: string;
};
