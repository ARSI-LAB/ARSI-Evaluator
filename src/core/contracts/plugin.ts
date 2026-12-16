import type { HardwareKind } from "./hardware.js";
import type { JsonValue } from "./task.js";

import type { ModelConfig, RuntimeAuth, Selection } from "./config.js";
import type { Environment } from "./environment.js";
import type { Metrics } from "./metrics.js";
import type { Reporter } from "./reporter.js";
import type { RunStore } from "./run-store.js";
import type { TaskScheduler } from "./scheduler.js";


export type PluginRole = "benchmark" | "environment" | "metrics" | "reporter" | "store" | "scheduler";

export type RoleImplementations = {
  benchmark: import("./protocol.js").TaskSource;
  environment: Environment;
  metrics: Metrics;
  reporter: Reporter;
  store: RunStore;
  scheduler: TaskScheduler;
};

/** Issued for one solve only, never part of model configuration or Ray transport. */
export type NativeAuthLease = {
  files: Record<string, string>;
  oauthToken?: string;
  secrets: string[];
  release(): Promise<void>;
};

export type NativeSolverBinding = {
  model: ModelConfig;
  auth?: never;
  native: {
    source: string;
    acquire(signal: AbortSignal): Promise<NativeAuthLease>;
  };
};

export type ServiceBinding = { model: ModelConfig; auth: RuntimeAuth };

export type ReportingFactoryContext = {
  configDirectory: string;
  resolvePath(path: string): string;
};

export type FactoryContext<R extends PluginRole> = R extends "metrics" | "reporter" ? ReportingFactoryContext : PluginFactoryContext;

export type PluginFactoryContext = {
  resultCodec?: import("./protocol.js").ResultCodec;
  /** Benchmark dependencies only. The selected runtime is reserved for protocol execution. */
  components?: ReadonlyMap<string, import("./component.js").BoundComponent>;
  benchmarkName?: string;
  componentName?: string;
  network?: import("./network.js").NetworkAccess;
  /** Bootstrap supplies the resolved hardware kind. */
  hardware?: HardwareKind;
  protocolOptions?: Record<string, JsonValue>;
  imageConfigFingerprint?: string;
  /** Nonfatal runtime diagnostics; never include credentials or private task data. */
  onWarning?: (message: string) => void;
  /** Aborts long-running decorated store operations when the run is cancelled. */
  signal?: AbortSignal;
  /** All declared services. A component applies `serviceName` from this map. */
  services: Record<string, ServiceBinding>;
  serviceName?: string;
  nativeSolver?: NativeSolverBinding;
  /** Execution placement, not a solver-specific user option. */
  environmentName?: string;
  /** A verified runtime source retained by a previous distributed run. */
  solverRuntimeBinding?: import("./config-transport.js").SolverRuntimeBinding;
  configDirectory: string;
  /** Local patch used to submit this run, when one was explicitly selected. */
  pluginPatchPath?: string;
  resolvePath(path: string): string;
};

export function bindService(runtime: Pick<PluginFactoryContext, "services">, name: string): ServiceBinding {
  const binding = runtime.services[name];
  if (!binding) throw new TypeError(`Component references unavailable service ${name}`);
  return binding;
}

export function bindComponentService(runtime: PluginFactoryContext): ServiceBinding {
  if (!runtime.serviceName) throw new TypeError("This component requires a model service");
  return bindService(runtime, runtime.serviceName);
}

export type PluginConfigValidator<T = Record<string, unknown>> = (config: unknown) => T;
export type PluginFactory<R extends PluginRole, T = Record<string, unknown>> = (
  config: T,
  runtime: FactoryContext<R>,
) => RoleImplementations[R] | Promise<RoleImplementations[R]>;

export type PreparedPlugin<R extends PluginRole> = (runtime: FactoryContext<R>) => Promise<RoleImplementations[R]>;
