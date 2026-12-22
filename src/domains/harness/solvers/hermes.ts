import { hermesSource } from "../../../runtimes/hermes/source.js";
import { hermesLocalTools, supportsHermesPolicy } from "../../../runtimes/hermes/tool-policy.js";
import { prepareHermes } from "../../../runtimes/hermes/prepare.js";
import { expectNonEmptyString } from "../../../core/validation/input.js";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import { unsupportedToolPolicy, type SolverToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import { HERMES_VERSION, hermesRuntimeInstallation } from "../../../runtimes/hermes/runtime.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";
type HermesOptions = { hermeshome?: string };
export function parseHermesConfig(value: unknown) {
  const { config, options } = parseHarnessOptions(value, "hermes", ["hermeshome"]);
  const result: HarnessConfig & HermesOptions = { ...options };
  if (config.hermeshome !== undefined)
    result.hermeshome = expectNonEmptyString(config.hermeshome, "solver.config.hermeshome");

  return result;
}
export class HermesSolver extends PreparedHarnessSolver<HermesOptions> {
  static readonly source = hermesSource;
  protected readonly inspectResources = HermesSolver.source.inspectResources;
  readonly kind = "hermes";
  readonly method = "hermes-mcp";

  readonly version = HERMES_VERSION;
  requirements(): RuntimeRequirement[] {
    return [{ name: "shell", version: "any", platform: "any" }];
  }
  protected validate(_candidate: ResourceIdentity, policy: SolverToolPolicy) {
    this.validateHostedLimits();
    if (!supportsHermesPolicy(policy))
      unsupportedToolPolicy(
        "hermes",
        "Hermes can install its own tools and middleware and cannot enforce these restrictions",
      );
  }
  protected install(harness: ResourceIdentity["harness"], signal: AbortSignal) {
    return this.options.runtime
      ? this.select(HermesSolver.source, harness, signal)
      : hermesRuntimeInstallation(signal, this.network, this.options.environmentName === "docker");
  }

  protected start(
    input: HarnessPreparation<HermesOptions>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    const options = input.options;
    if (
      options.webSearch === "disabled" &&
      (!hermesLocalTools(options) ||
        this.options.environmentName !== "docker" ||
        session.executionNetwork !== "model-api" ||
        this.harnessVersion !== HERMES_VERSION ||
        (this.options.runtime && !("version" in this.options.runtime)))
    ) {
      unsupportedToolPolicy(
        "hermes",
        "locked local tools require the pinned Hermes runtime in a model-api Docker session",
      );
    }
    return prepareHermes(input, session, context, candidate);
  }
}
