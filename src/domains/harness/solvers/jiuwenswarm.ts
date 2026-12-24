import { jiuwenswarmSource } from "../../../runtimes/jiuwenswarm/source.js";
import type { JiuwenswarmBuild } from "../../../runtimes/jiuwenswarm/build.js";
import { preparedDefaults } from "./resolve-resources.js";
import { prepareJiuwenswarm, prepareJiuwenswarmDocker } from "../../../runtimes/jiuwenswarm/prepare.js";
import { expectNonEmptyString, expectPositiveInteger } from "../../../core/validation/input.js";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import {
  JIUWENSWARM_VERSION,
  jiuwenswarmEnvironmentInstallation,
} from "../../../runtimes/jiuwenswarm/runtime.js";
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
  readonly version = JIUWENSWARM_VERSION;
  requirements(): RuntimeRequirement[] {
    return this.options.environmentName === "docker"
      ? super.requirements()
      : [{ name: "shell", version: "any", platform: "any" }];
  }
  protected install(harness: ResourceIdentity["harness"], signal: AbortSignal) {
    return this.options.runtime
      ? this.select(JiuwenswarmSolver.source, harness, signal)
      : jiuwenswarmEnvironmentInstallation(this.requirePath(), this.options.environmentName, signal);
  }

  protected async describe(provenance: RuntimeProvenance) {
    // The companion checkout uses a host venv or resolves transitive wheels at
    // Docker install time. Neither can be reconstructed from its SDK id alone.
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
          ? { jiuwenswarmPython: extra.jiuwenswarmPython }
          : {}),
      },
      session,
      context,
      candidate,
    );
  }
}
