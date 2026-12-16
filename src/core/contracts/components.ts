import type { TaskSource, Protocol, ProtocolIdentity } from "./protocol.js";
import type { Environment } from "./environment.js";
import type { Metrics } from "./metrics.js";
import type { Reporter } from "./reporter.js";
import type { RunStore } from "./run-store.js";
import type { TaskScheduler } from "./scheduler.js";
import type { RuntimeComponent, BoundComponent } from "./component.js";
import type { RunManifest } from "./result.js";

export type RunComponents = {
  benchmark: TaskSource;
  protocol: Protocol;
  protocolIdentity: ProtocolIdentity;
  runtimeReference?: { digest: string; entry: string };
  retainRuntime?(directory: string, signal: AbortSignal): Promise<void>;
  environment: Environment;
  domain: ReadonlyMap<string, BoundComponent>;
  executor?: RuntimeComponent;
  metrics: Metrics[];
  reporter: Reporter;
  store: RunStore;
  scheduler: TaskScheduler;
  pluginVersions: Record<string, string>;
  pluginRuntime?: NonNullable<RunManifest["pluginRuntime"]>;
};
