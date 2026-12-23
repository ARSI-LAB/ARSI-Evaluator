import { deepagentsSource } from "../../../runtimes/deepagents/source.js";
import type { DeepagentsBuild } from "../../../runtimes/deepagents/build.js";
import { prepareDeepagentsDocker, prepareDeepagentsLocal } from "../../../runtimes/deepagents/prepare.js";
import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import {
  DEEPAGENTS_VERSION,
  deepagentsEnvironmentInstallation,
  deepagentsPythonProvenance,
} from "../../../runtimes/deepagents/runtime.js";
import { preparedDefaults } from "./resolve-resources.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";

export const defaultGraph = (signal?: AbortSignal) => preparedDefaults("deepagents", signal);
export function parseDeepagentsConfig(value: unknown) {
  const { options } = parseHarnessOptions(value, "deepagents", []);
  const result: HarnessConfig = { ...options };

  return result;
}
export class DeepagentsSolver extends PreparedHarnessSolver<{}, DeepagentsBuild> {
  static readonly source = deepagentsSource;
  protected readonly inspectResources = DeepagentsSolver.source.inspectResources;
  readonly kind = "deepagents";
  readonly method = "langchain-middleware";

  protected readonly defaults = defaultGraph;
  readonly version = DEEPAGENTS_VERSION;
  protected install(harness: ResourceIdentity["harness"], signal: AbortSignal) {
    return this.options.runtime
      ? this.select(DeepagentsSolver.source, harness, signal)
      : deepagentsEnvironmentInstallation(this.requirePath(), this.options.environmentName, signal);
  }
  protected async describe(
    provenance: RuntimeProvenance,
    _candidate: ResourceIdentity,
    signal: AbortSignal,
  ) {
    provenance.pythonRuntime = await deepagentsPythonProvenance(this.options.environmentName, signal);
  }

  protected start(
    input: HarnessPreparation,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    const extra = this.selected;
    const project = {
      ...input,
      ...(extra && "deepagentsTarget" in extra && extra.deepagentsTarget
        ? { deepagentsTarget: extra.deepagentsTarget }
        : {}),
    };
    return this.options.environmentName === "docker"
      ? prepareDeepagentsDocker(project, session, context, candidate)
      : prepareDeepagentsLocal(project, session, context, candidate);
  }
}
