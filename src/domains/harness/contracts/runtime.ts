import type { HarnessRuntimeExport, HarnessRuntimeRequest, RuntimeTarget } from "../../../core/contracts/solver-runtime.js";
import type { SolverRuntimeInspection } from "../../../core/contracts/experiment-commands.js";
import type { RuntimeInstallation } from "../../../core/contracts/environment.js";
import type { NetworkAccess } from "../../../core/contracts/network.js";
import type { JsonValue } from "../../../core/contracts/task.js";

type JsonObject = Record<string, JsonValue>;

/** Override both operations together if copying the default file inventory loses dependencies. */
export type ProgramOperations = {
  state?: JsonObject;
  requirements?: string[];
  verifyCapture?(): void;
  capture?(destination: string, signal: AbortSignal): Promise<string>;
  export?(destination: string, signal: AbortSignal): Promise<HarnessRuntimeExport>;
};

/** A Solver may reuse the standard lock and export operations with its own discovery rules. */
export type RuntimeSupport = {
  /** Only used for a pre-SDK selector, never for new experiments. */
  legacyDefault?: JsonObject;
  latest?(signal: AbortSignal, network: NetworkAccess): Promise<string | { version: string; releaseLock: JsonObject }>;
  /** Find immutable metadata for a specific release outside the bundled mapping. */
  pin?(version: string, signal: AbortSignal, network: () => Promise<NetworkAccess>): Promise<JsonObject | undefined>;
  requiresLock?(version: string, signal: AbortSignal): Promise<boolean>;
  resolve(request: RuntimeTarget<HarnessRuntimeRequest>, config: JsonObject): Promise<{
    inspection: SolverRuntimeInspection;
    path?: string;
    program?: ProgramOperations;
    inventory?: () => Promise<RuntimeInstallation["files"]>;
  }>;
};
