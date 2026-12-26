import type { RecoveryProvider } from "./resources.js";
import type { ErrorCode } from "../errors/registry.js";
import type { AttemptKey, RuntimePaths } from "./result.js";
import type { ActivityListener } from "./activity.js";
import type { RuntimeInstallation, RuntimeRequirement } from "./environment.js";

/** Stable across package copies and JS plugins. A new major contract gets a new id. */
export interface ComponentContract<T> {
  readonly id: string;
  accepts(value: unknown): value is T;
}

export type ComponentSlot = {
  contract: ComponentContract<unknown>;
  required?: boolean;
  runtime?: boolean;
  default?: string;
  service?: "required" | "auto";
  serviceOptionalFor?: readonly string[];
};

export type ComponentSlots = Record<string, ComponentSlot>;

/** An optional slot supplies a runtime only when a component was selected. */
export function selectedRuntimeSlot(slots: ComponentSlots, selections: Record<string, unknown>): string | undefined {
  return Object.keys(slots).find(key => slots[key]?.runtime && Object.hasOwn(selections, key));
}

export type AttemptContext = {
  /** Best-effort, domain-validated metadata. Never send request bodies or environment paths. */
  observeRuntime?: (event: import("./task.js").JsonValue) => void;
  observeModelRequest?: import("./observations.js").ModelObserver;
  resources?: import("./resources.js").ResourceScopeManager;
  key: AttemptKey;
  paths: RuntimePaths;
  signal: AbortSignal;
  /** Time left in the active operation, capped by the unit deadline. */
  remainingMs?: () => number;
  /** Public prompt for runtime adapters whose output stream omits the input. */
  prompt?: string;
  /** Selected model for runtime protocols that omit it from their native events. */
  modelName?: string;
  activity?: ActivityListener;
  /** Nonfatal runtime diagnostics; do not change scoring or terminate the task. */
  warning?: (warning: { code: ErrorCode; message: string }) => void;
};

/** Opaque, credential-free candidate/runtime identifiers; never host paths. */
export type RuntimeProvenance = Record<string, string>;

export interface RuntimeComponent extends RecoveryProvider {
  requirements(): RuntimeRequirement[];
  provenance?(signal: AbortSignal, previous?: RuntimeProvenance): Promise<RuntimeProvenance>;
  runtimeInstallation?(signal: AbortSignal): Promise<RuntimeInstallation>;
}

export type BoundComponent = { contract: string; value: unknown };

export function componentValue<T>(components: ReadonlyMap<string, BoundComponent>, slot: string, contract: ComponentContract<T>): T {
  const selected = components.get(slot);
  if (!selected || selected.contract !== contract.id || !contract.accepts(selected.value))
    throw new TypeError("Missing or incompatible component " + slot + " (" + contract.id + ")");
  return selected.value;
}
