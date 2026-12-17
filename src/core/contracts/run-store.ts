import type { MeasurementMetricFile, MetricResults } from "./metrics.js";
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
  ResultLayout,
} from "./result.js";
import type { JsonValue } from "./task.js";
import type { UnitReportDocument } from "./reporter.js";

export interface RunStore {
  readonly controlDirectory?: string;
  create(root: string, manifest: RunManifest, safeConfig: JsonValue): Promise<void>;
  open(runDir: string): Promise<RunManifest>;
  allocate(key: AttemptKey): Promise<AttemptPaths>;
  listAttempts(): Promise<AttemptSummary[]>;
  currentUnitResult?(unitId: string): Promise<AttemptRecord | null>;
  /** Return the selected record and its matching remote diagnostics together, or null if either is absent. */
  remoteUnitResult?(unitId: string): Promise<{ record: AttemptRecord; remote: RemoteAttemptState } | null>;
  updateRun(patch: Partial<Pick<RunManifest, "status" | "finishedAt" | "durationMs" | "preparationRounds" | "source" | "unitIds" | "failure" | "initializationFailures">> & { resultLayout?: ResultLayout }): Promise<void>;
  commit(record: AttemptRecord, files: FileManifest): Promise<void>;
  /** Atomically admit only the currently allocated remote attempt; false keeps late evidence quarantined. */
  importAttempt?(record: AttemptRecord, files: FileManifest, sourceRoot: string): Promise<boolean>;
  updateRemoteAttempt?(update: RemoteAttemptUpdate): Promise<void>;
  snapshot(): Promise<ResultSnapshot>;
  /** Resume starts a separate report directory; updates replace the current reports. */
  saveReportBundle(snapshotDigest: string, metrics: MetricResults, markdown: string, reports: UnitReportDocument[], mode?: "update" | "resume", measurementFiles?: MeasurementMetricFile[]): Promise<void>;
  close(): Promise<void>;
}
