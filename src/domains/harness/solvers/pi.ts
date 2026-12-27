import { piSource } from "../../../runtimes/pi/source.js";
import { preparedDefaults } from "./resolve-resources.js";
import { preparePi } from "../../../runtimes/pi/prepare.js";
import { createHash } from "node:crypto";
import { assertJsonValue, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { canonicalJson } from "../../../core/results/run-manifest.js";
import {
  parseWebToolNames,
  type SolverToolPolicy,
  type WebToolNames,
} from "../../../runtimes/shared/solver-tool-policy.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import {
  PI_VERSION,
  describePiRuntime,
  piDockerOptions,
  disposePiRuntime,
  type PiRuntime,
} from "../../../runtimes/pi/runtime.js";
import { PiSdkSelection } from "../../../runtimes/pi/sdk-source.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";
type PiOptions = { pi?: { settings?: Record<string, JsonValue> } & WebToolNames };
export function parsePiConfig(value: unknown) {
  const { config, options } = parseHarnessOptions(value, "pi", ["pi"]);
  const result: HarnessConfig & PiOptions = { ...options };
  if (config.pi !== undefined) {
    const pi = expectRecord(config.pi, "solver.config.pi");
    rejectUnknown(pi, ["settings", "webSearchTools", "webFetchTools"], "solver.config.pi");
    result.pi = parseWebToolNames(pi, "solver.config.pi", options);
    if (pi.settings !== undefined) {
      const settings = expectRecord(pi.settings, "solver.config.pi.settings");
      assertJsonValue(settings, "solver.config.pi.settings");
      result.pi.settings = settings;
    }
  }

  return result;
}
export class PiSolver extends PreparedHarnessSolver<PiOptions> {
  static readonly source = piSource;
  protected readonly inspectResources = PiSolver.source.inspectResources;
  readonly kind = "pi";
  readonly method = "pi-sdk";

  protected readonly defaults = (signal?: AbortSignal) => preparedDefaults("pi", signal);
  readonly version = PI_VERSION;
  private readonly piRuntime: PiRuntime = {};
  private piArtifactDigest?: string;
  private piConfigurationDigest?: string;
  private sdk?: PiSdkSelection;
  protected async cleanup() {
    await Promise.all([disposePiRuntime(this.piRuntime), this.sdk?.dispose()]);
  }
  protected validate(identified: ResourceIdentity, policy: SolverToolPolicy) {
    super.validate(identified, policy);
    this.piArtifactDigest = identified.digest;
    this.piConfigurationDigest = createHash("sha256")
      .update(
        canonicalJson(
          this.options.pi?.webSearchTools || this.options.pi?.webFetchTools
            ? ({ ...this.options.pi, ...policy } as JsonValue)
            : ((this.options.pi?.settings ?? {}) as JsonValue),
        ),
      )
      .digest("hex");
  }
  protected async install(_harness: ResourceIdentity["harness"], signal: AbortSignal) {
    const base = await describePiRuntime(
      this.requirePath(),
      this.piArtifactDigest,
      this.piConfigurationDigest,
      this.piRuntime,
      signal,
      piDockerOptions(this.options.environmentName, this.options.runtime),
    );
    if (!this.options.runtime) return base;
    this.sdk ??= new PiSdkSelection(
      this.options.runtime,
      this.options.configDirectory ?? process.cwd(),
      this.network,
      this.options.frozen,
    );
    this.selected = await this.sdk.get(base, signal);
    return this.selected.installation;
  }
  protected async describe(provenance: RuntimeProvenance, candidate: ResourceIdentity) {
    provenance.artifact = candidate.digest;
    provenance.configuration = this.piConfigurationDigest!;
    if (this.selected) provenance.piSdkVersion = this.selected.version;
  }

  protected start(
    input: HarnessPreparation<PiOptions>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    return preparePi({ ...input, piArtifactDigest: this.piArtifactDigest }, session, context, candidate);
  }
}
