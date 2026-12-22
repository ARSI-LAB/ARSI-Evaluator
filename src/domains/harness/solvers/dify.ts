import { inspect as inspectNativeResources } from "../../../runtimes/dify/assets/resources.mjs";
import { solverSource } from "../../../runtimes/shared/solver-source.js";
import { prepareDify } from "../../../runtimes/dify/prepare.js";
import { parseDifyOptions, type DifyOptions } from "../../../runtimes/dify/config.js";
import { DIFY_RUNNER_VERSION, difyRuntimeInstallation } from "../../../runtimes/dify/runtime.js";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import { unsupportedToolPolicy, type SolverToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import { RuntimeError } from "../../../runtimes/shared/runtime-process.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";
type DifySettings = { dify?: DifyOptions };
export function parseDifyConfig(value: unknown) {
  const { config, options } = parseHarnessOptions(value, "dify", ["dify"], false);
  const result: HarnessConfig & DifySettings = { ...options };

  result.dify = parseDifyOptions(config.dify);
  if (result.runtime)
    throw new TypeError("Dify is a remote service. Configure the workflow through resources.path");
  if (Boolean(result.path) === Boolean(result.dify.appId))
    throw new TypeError("Dify requires exactly one of resources.path or dify.appId");
  if (!result.path && (result.dify.registryPath || result.dify.filesInput))
    throw new TypeError("Dify registryPath and filesInput require workflow resources");

  return result;
}
export class DifySolver extends PreparedHarnessSolver<DifySettings> {
  static readonly source = solverSource({
    name: "dify",
    inspectResources: inspectNativeResources,
    async inspect() {
      return { harness: "dify", source: "default", kind: "remote", status: "recognized" };
    },
    async input() { return undefined; },
  });
  protected readonly inspectResources = DifySolver.source.inspectResources;
  readonly kind = "dify";
  readonly method = undefined;

  readonly version = undefined;
  requirements(): RuntimeRequirement[] {
    return [{ name: "node", version: "24.x", platform: "any" }];
  }
  protected validate(_candidate: ResourceIdentity, policy: SolverToolPolicy) {
    this.validateHostedLimits();
    if (Object.keys(policy).length)
      unsupportedToolPolicy("dify", "tool policy is controlled by the published workflow");
    if (!this.options.dify) throw new RuntimeError("CONFIG_INVALID", "Dify requires dify.baseUrl");
  }
  protected install(_harness: ResourceIdentity["harness"], signal: AbortSignal) {
    return difyRuntimeInstallation(signal);
  }
  protected async describe(provenance: RuntimeProvenance, candidate: ResourceIdentity) {
    provenance.harnessVersionRange = candidate.harness.versionRange;
    provenance.runnerVersion = DIFY_RUNNER_VERSION;
    // The service API key selects the remote app. Neither the user's label nor
    // the local publication receipt pins the remote workflow revision.
    provenance.runtimeReproducibility = "limited";
    provenance.workflowRevision = "unverified";
    if (this.options.dify?.appId) {
      provenance.declaredAppId = this.options.dify.appId;
      provenance.appIdentity = "unverified";
    }
  }

  protected start(
    input: HarnessPreparation<DifySettings>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    if (input.options.webSearch === "disabled")
      unsupportedToolPolicy(
        "dify",
        "the workflow owns web tools and cannot guarantee that hosted search is disabled",
      );
    return prepareDify(input.path, this.options.dify!, session, context, candidate, input.model);
  }
}
