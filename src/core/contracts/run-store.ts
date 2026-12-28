import type {
  AttemptKey,
  AttemptPaths,
  AttemptRecord,
  AttemptSummary,
  FileManifest,
  ResultSnapshot,
  RunManifest,
  RemoteAttemptState,
  RemoteAttemptUpdate,
  UnitEntry,
} from "./result.js";
import type { JsonValue } from "./task.js";
import type { ReportBundle } from "./reporter.js";

export interface RunStore {
  readonly controlDirectory?: string;
  /** The store persists inline request evidence with its file inventory. */
  readonly supportsInlineObservations?: boolean;
  create(root: string, manifest: RunManifest, safeConfig: JsonValue): Promise<void>;
  open(runDir: string): Promise<RunManifest>;
  /** Optional non-blocking live copy. The committed evidence is authoritative. */
  observeModelRequest?(key: AttemptKey, request: import("./observations.js").ModelRequest): void;
  observeEvidence?(key: AttemptKey, kind: string, change: JsonValue): void;
  observeWorkspace?(key: AttemptKey, paths: AttemptPaths): void;
  allocate(key: AttemptKey): Promise<AttemptPaths>;
  listAttempts(): Promise<AttemptSummary[]>;
  currentUnitResult?(unitId: string): Promise<AttemptRecord | null>;
  /** Return the selected record and its matching remote diagnostics together, or null if either is absent. */
  remoteUnitResult?(unitId: string): Promise<{ record: AttemptRecord; remote: RemoteAttemptState } | null>;
  updateRun(patch: Partial<Pick<RunManifest, "status" | "finishedAt" | "durationMs" | "preparationRounds" | "source" | "units" | "failure" | "initializationFailures" | "resourceRecoveries">> & { requestedMetrics?: string[] }): Promise<void>;
  commit(record: AttemptRecord, files: FileManifest): Promise<void>;
  /** Atomically admit only the currently allocated remote attempt; false keeps late evidence quarantined. */
  importAttempt?(record: AttemptRecord, files: FileManifest, sourceRoot: string): Promise<boolean>;
  updateRemoteAttempt?(update: RemoteAttemptUpdate): Promise<void>;
  snapshot(): Promise<ResultSnapshot>;
  /** Resume starts a separate report directory; updates replace the current reports. */
  saveReportBundle(bundle: ReportBundle): Promise<void>;
  close(): Promise<void>;
}
