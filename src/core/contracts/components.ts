import type { UnitSource, Protocol, ProtocolIdentity } from "./protocol.js";
import type { Environment } from "./environment.js";
import type { Metrics } from "./metrics.js";
import type { Reporter } from "./reporter.js";
import type { RunStore } from "./run-store.js";
import type { UnitScheduler } from "./scheduler.js";
import type { RuntimeComponent, BoundComponent } from "./component.js";
import type { RunManifest } from "./result.js";

export type RunComponents = {
  referenceOrigins?: Readonly<Record<string, string>>;
  benchmark: UnitSource;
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
  scheduler: UnitScheduler;
  pluginVersions: Record<string, string>;
  pluginRuntime?: NonNullable<RunManifest["pluginRuntime"]>;
};
