import type { EffectiveConfig } from "./config.js";
import type { JsonValue } from "./task.js";

export type ExperimentCommandContext = {
  experiment: EffectiveConfig;
  directory: string;
  origins: Record<string, string>;
};
export type DoctorContext = ExperimentCommandContext & {
  signal: AbortSignal;
  serviceKey?: string;
  check: (name: string, probe: () => Promise<unknown>) => Promise<void>;
};

/** Optional callbacks owned by a registered component. Inspect must be offline and side-effect free. */
export type ExperimentCommands<T> = {
  doctor?: (config: T, context: DoctorContext) => Promise<void>;
  inspect?: (config: T, context: ExperimentCommandContext) => CommandPreview | undefined;
};
export type CommandPreview = {
  executable: string;
  arguments: string[];
  plannedCommands: { point: string; argv: string[] }[];
  actualCommandArtifact?: string;
  service?: string;
  concurrency?: number[] | "configured";
  managed?: string[];
  sources?: Record<string, JsonValue>;
};
