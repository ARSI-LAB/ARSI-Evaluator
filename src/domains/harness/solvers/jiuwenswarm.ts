import { unavailable } from "../../../runtimes/shared/runtime-source.js";
import { jiuwenswarmSource } from "../../../runtimes/jiuwenswarm/source.js";
import type { JiuwenswarmBuild } from "../../../runtimes/jiuwenswarm/build.js";
import { preparedDefaults } from "./resolve-resources.js";
import { prepareJiuwenswarm, prepareJiuwenswarmDocker } from "../../../runtimes/jiuwenswarm/prepare.js";
import { expectNonEmptyString, expectPositiveInteger } from "../../../core/validation/input.js";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import { jiuwenswarmEnvironmentInstallation } from "../../../runtimes/jiuwenswarm/runtime.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";
type JiuwenswarmOptions = { jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number };
export function parseJiuwenswarmConfig(value: unknown) {
  const { config, options } = parseHarnessOptions(value, "jiuwenswarm", [
    "jiuwenswarmhome",
    "jiuwenswarmTimeoutSeconds",
  ]);
  const result: HarnessConfig & JiuwenswarmOptions = { ...options };
  if (config.jiuwenswarmhome !== undefined)
    result.jiuwenswarmhome = expectNonEmptyString(config.jiuwenswarmhome, "solver.config.jiuwenswarmhome");
  if (config.jiuwenswarmTimeoutSeconds !== undefined)
    result.jiuwenswarmTimeoutSeconds = expectPositiveInteger(
      config.jiuwenswarmTimeoutSeconds,
      "solver.config.jiuwenswarmTimeoutSeconds",
    );

  return result;
}
export class JiuwenswarmSolver extends PreparedHarnessSolver<JiuwenswarmOptions, JiuwenswarmBuild> {
  static readonly source = jiuwenswarmSource;
  protected readonly inspectResources = JiuwenswarmSolver.source.inspectResources;
  readonly kind = "jiuwenswarm";
  readonly method = "jiuwenswarm-rail";

  protected readonly defaults = (signal?: AbortSignal) => preparedDefaults("jiuwenswarm", signal);
  protected version: string | undefined;
  requirements(): RuntimeRequirement[] {
    return this.options.environmentName === "docker"
      ? super.requirements()
      : [{ name: "shell", version: "any", platform: "any" }];
  }
  protected install(harness: ResourceIdentity["harness"], signal: AbortSignal, lockedVersion?: string) {
    if (this.options.runtime) return this.select(JiuwenswarmSolver.source, harness, signal);
    // Normal runs receive a frozen selection. Older runs without a release
    // archive still have an exact version in their recorded provenance.
    this.version ??= lockedVersion;
    if (!this.version) throw unavailable(this.kind, "missing resolved JiuwenSwarm release");
    return jiuwenswarmEnvironmentInstallation(this.requirePath(), this.options.environmentName, signal, this.version);
  }

  protected async describe(provenance: RuntimeProvenance) {
    // The top-level PyPI version is pinned, but transitive dependencies are resolved at install time.
    if (!this.options.runtime) {
      provenance.runtimeSelection = "default";
      provenance.runtimeReproducibility = "limited";
    }
  }

  protected start(
    input: HarnessPreparation<JiuwenswarmOptions>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    const extra = this.selected;
    if (this.options.environmentName === "docker")
      return prepareJiuwenswarmDocker(input, session, context, candidate);
    return prepareJiuwenswarm(
      {
        ...input,
        ...(extra && "jiuwenswarmPython" in extra && extra.jiuwenswarmPython
          ? { jiuwenswarmPython: extra.jiuwenswarmPython, checkout: extra.checkout === true }
          : {}),
      },
      session,
      context,
      candidate,
    );
  }
}
