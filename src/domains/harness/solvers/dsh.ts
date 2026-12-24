import { dshSource } from "../../../runtimes/dsh/source.js";
import type { DshBuild } from "../../../runtimes/dsh/build.js";
import { localDshIdentity } from "../../../runtimes/dsh/local-runtime.js";
import { rm } from "node:fs/promises";
import { prepareDsh } from "../../../runtimes/dsh/prepare.js";
import { createHash } from "node:crypto";
import { expectNonEmptyString } from "../../../core/validation/input.js";
import type { EnvironmentSession } from "../../../core/contracts/environment.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import { pickSolverToolPolicy, unsupportedToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import { DSH_VERSION, describeDshRuntime, type DshRuntime } from "../../../runtimes/dsh/runtime.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

import { PreparedHarnessSolver, type HarnessConfig, parseHarnessOptions } from "./prepared-harness.js";
type DshOptions = { dshhome?: string; dshprofile?: string; environmentName?: string };
export function parseDshConfig(value: unknown) {
  const { config, options } = parseHarnessOptions(value, "dsh", ["dshhome", "dshprofile"]);
  const result: HarnessConfig & DshOptions = { ...options };
  if (config.dshhome !== undefined)
    result.dshhome = expectNonEmptyString(config.dshhome, "solver.config.dshhome");
  if (config.dshprofile !== undefined) {
    result.dshprofile = expectNonEmptyString(config.dshprofile, "solver.config.dshprofile");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(result.dshprofile))
      throw new TypeError("solver.config.dshprofile must match /^[a-z0-9][a-z0-9-]*$/");
  }

  return result;
}
export class DshSolver extends PreparedHarnessSolver<DshOptions, DshBuild> {
  static readonly source = dshSource;
  protected readonly inspectResources = DshSolver.source.inspectResources;
  readonly kind = "dsh";
  readonly method = "cordis-tools";

  private dshRuntime?: DshRuntime;
  get version() {
    return this.dshRuntime?.version ?? DSH_VERSION;
  }
  protected async cleanup() {
    const directory = this.dshRuntime?.directory;
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  protected async install(
    harness: ResourceIdentity["harness"],
    signal: AbortSignal,
    lockedVersion?: string,
  ) {
    if (
      this.options.runtime &&
      !("source" in this.options.runtime && this.options.environmentName === "local")
    )
      return this.select(DshSolver.source, harness, signal);
    this.dshRuntime = await describeDshRuntime(
      this.options.environmentName,
      signal,
      harness.versionRange,
      this.dshRuntime,
      this.network,
      lockedVersion,
    );
    return this.dshRuntime.installation;
  }
  protected async describe(
    provenance: RuntimeProvenance,
    _candidate: ResourceIdentity,
    signal: AbortSignal,
  ) {
    const policy = pickSolverToolPolicy(this.options);
    const harnessVersion = this.harnessVersion;
    if (
      Object.keys(policy).length > 0 &&
      (harnessVersion !== DSH_VERSION || (this.options.runtime && !("version" in this.options.runtime)))
    ) {
      unsupportedToolPolicy("dsh", `tool policy requires the validated runtime ${DSH_VERSION}`);
    }
    if (this.dshRuntime?.localDsh && this.options.runtime) {
      provenance.runtimeSelection = "local";
      provenance.runtimeReproducibility = "limited";
      const { entry, version } = this.dshRuntime.localDsh;
      const identity = await localDshIdentity(entry, version, signal);
      provenance.runtimeSourceContent = identity.source;
      provenance.runtimeDependencyContent = identity.dependencies;
      provenance.installation =
        "external-dsh:" + createHash("sha256").update(provenance.installation!).digest("hex");
    }
  }

  protected start(
    input: HarnessPreparation<DshOptions>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ) {
    const extra = this.selected;
    return prepareDsh(
      {
        ...input,
        ...(extra && "dshEntry" in extra && extra.dshEntry ? { dshEntry: extra.dshEntry } : {}),
        ...(extra && "dshSdkBase" in extra && extra.dshSdkBase ? { dshSdkBase: extra.dshSdkBase } : {}),
        ...(this.dshRuntime?.localDsh ? { localDsh: this.dshRuntime.localDsh } : {}),
      },
      session,
      context,
      candidate,
    );
  }
}
