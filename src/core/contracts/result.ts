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

export type Usage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

/** Attempt-relative path of the collected solver trajectory. */
export const TRAJECTORY_EVIDENCE_PATH = "agent/trajectory.json";

export type AttemptKey = {
  runId: string;
  unitId: string;
  attemptId: string;
};

export type AttemptPaths = { root: string };

export type RuntimePaths = {
  root: string;
  agent: string;
  verifier: string;
  artifacts: string;
};

export type Phase = "prepare" | "install" | "environment" | "execute" | "solve" | "transfer" | "verify" | "collect" | "cleanup" | "store";

export type Failure = {
  phase: Phase;
  code: ErrorCode;
  message: string;
} & ErrorMetadata;

/** Nonfatal diagnostics have no retry or dispatch policy. */
export type Warning = Pick<Failure, "phase" | "code" | "message">;

export type Collection = {
  trajectory: "complete" | "partial" | "missing" | "not-produced";
  artifacts: "complete" | "partial" | "missing" | "not-produced";
};

export type Assessment =
  | { status: "valid"; passed?: boolean; score?: number; reason?: string }
  | { status: "invalid" | "unavailable"; reason: string };

export type DomainResult = {
  schema: string;
  version: number;
  payload: JsonValue;
};

export type ExecutionFacts = {
  key: AttemptKey;
  executionStatus: "completed" | "timed-out" | "failed" | "cancelled";
  cleanupStatus: "cleaned" | "unconfirmed";
  stages?: { name: string; durationMs: number }[];
  accounting?: { usage: Usage; cost: number | null; currency: string | null; complete: boolean };
  errors: Failure[];
  warnings?: Warning[];
  collection: Collection;
  trajectory?: string;
  environments: Record<string, JsonValue>;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  phaseDurationMs: Partial<Record<Phase, number>>;
  readiness?: { roundId: string; readyAt: string; queueDurationMs: number };
};

/** The host owns facts. A protocol contributes a conclusion and a versioned payload. */
export type AttemptRecord = ExecutionFacts & {
  schemaVersion: 3;
  assessment: Assessment;
  result?: DomainResult;
};

export type EvidenceDescription = {
  kind: string;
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
  schemaVersion: 2;
  files: FileEntry[];
  missing: (Partial<EvidenceDescription> & { path: string; reason: string })[];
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
  schemaVersion: 3;
  /** Dependency planning is orthogonal to the persisted schema version. */
  preparationKind: "planned" | "on-demand";
  preparationRounds?: PreparationRound[];
  runId: string;
  source: SourceLock | null;
  failure?: Failure | null;
  initializationFailures?: Failure[];
  units: UnitEntry[];
  configFingerprint: string;
  /** Credential-free runtime selections for human-readable reporting. */
  configSummary?: JsonValue;
  /** Evaluator package and runtime identity for downstream measurement conditions. */
  identity?: RunIdentity;
  runtimeProvenance?: RuntimeProvenance;
  solverRuntime?: { digest: string; entry: string };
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
  phaseDurationMs: Partial<Record<"solveEnvironment" | "verifyEnvironment", number>>;
  imagePhaseDurationMs?: { solve?: EnvironmentPreparationTimings; verify?: EnvironmentPreparationTimings };
  environmentTimeouts?: { solve?: PreparationStageTiming; verify?: PreparationStageTiming };
  error?: string;
  failure?: Failure;
};

export type PreparationRound = {
  timeoutPolicy?: "task-concurrency-v1";
  nodeConcurrency?: Record<string, number>;
  mode?: "batch" | "pipeline";
  concurrency?: number;
  lookahead?: number;
  tasks?: UnitPreparationTiming[];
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
