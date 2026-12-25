import type { SolverRuntimeInspection } from "./experiment-commands.js";
import type { NetworkAccess } from "./network.js";
import type { JsonValue } from "./task.js";

type JsonObject = Record<string, JsonValue>;

export type HarnessRuntimeRequest = {
  solver: { name: string; config?: JsonObject };
  directory: string;
  /** A benchmark selector lets inspection honor the same profile defaults as evaluation. */
  benchmark?: { name: string; version?: string; scenario?: string };
  environment?: string;
  platform?: string;
  signal: AbortSignal;
  networkConfigPath?: string;
  /** The caller captures the candidate tree separately and supplies it for each evaluation. */
  candidateSource?: boolean;
  /** A versioned lock or the original pre-SDK program record. */
  previous?: JsonObject;
};

export type HarnessRuntimeInspection = {
  /** Normalized solver.config.runtime only. No service, resource or credential data. */
  config: JsonObject;
  /** Original selection with absolute paths, before local discovery or restoration. */
  requested: JsonObject;
  /** An explicit project which the caller may independently authorize for editing. */
  source?: { directory: string; commit?: string };
  inspection: SolverRuntimeInspection;
};

export type HarnessRuntimeLock = {
  schemaVersion: 1;
  solver: string;
  selector: string;
  config: JsonObject;
  identity: { version?: string; digest?: string };
  state?: JsonObject;
};

export type HarnessRuntimeLockRequest = HarnessRuntimeRequest & {
  destination: string;
  /** For migration from experiments which persisted a pinned config only. */
  previousConfig?: JsonObject;
};

export type HarnessRuntimeExportRequest = HarnessRuntimeRequest & {
  destination: string;
  sourceDirectory?: string;
};

export type HarnessRuntimeExport = {
  runtime?: JsonObject;
  files?: { path: string; digest: string }[];
  requirements?: string[];
};

export type RuntimeTarget<T> = T & { environment: string };

export type HarnessRuntimeOperations = {
  inspect(request: RuntimeTarget<HarnessRuntimeRequest>): Promise<HarnessRuntimeInspection>;
  lock(request: RuntimeTarget<HarnessRuntimeLockRequest>, network: () => Promise<NetworkAccess>): Promise<HarnessRuntimeLock>;
  export(request: RuntimeTarget<HarnessRuntimeExportRequest>): Promise<HarnessRuntimeExport>;
};
