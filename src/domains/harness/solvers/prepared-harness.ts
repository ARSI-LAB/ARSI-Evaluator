import { observeTree } from "../../../runtimes/shared/resource-observations.js";
import { checkAgentLimits, modelWithLimits, parseAgentOptions, type AgentLimits } from "./agent-limits.js";
import { sameCandidate } from "../../../runtimes/shared/preparation-state.js";
import type { ModelConfig, RuntimeAuth } from "../../../core/contracts/config.js";
import { expectRecord } from "../../../core/validation/input.js";
import type {
  EnvironmentSession,
  RuntimeInstallation,
  RuntimeRequirement,
} from "../../../core/contracts/environment.js";
import type { PreparedSolver, Solver } from "../contracts/solver.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { SolveResult } from "../contracts/result.js";
import type { PublicTask } from "../contracts/task.js";
import {
  pickSolverToolPolicy,
  sessionToolPolicy,
  toolPolicyProvenance,
  type SolverToolPolicy,
} from "../../../runtimes/shared/solver-tool-policy.js";
import { RuntimeError } from "../../../runtimes/shared/runtime-process.js";
import type { ResourceIdentity } from "../../../runtimes/shared/resource-tree.mjs";
import { assertHarnessVersionCompatible } from "../../../runtimes/shared/version-range.js";
import { parseRuntimeSource, type RuntimeSource } from "../../../runtimes/shared/runtime-source.js";
import { ProjectSelection, type ProjectBuilder, type RuntimeSnapshot } from "../../../runtimes/shared/project-build.js";
import { resourcePath } from "./resources.js";
import type { HarnessPreparation } from "../../../runtimes/shared/preparation-state.js";

export type HarnessOptions = SolverToolPolicy & {
  limits?: AgentLimits;
  environmentName?: string;
  runtime?: RuntimeSource;
  frozen?: string;
  configDirectory?: string;
};
export type HarnessConfig = AgentLimits & SolverToolPolicy & { path?: string; runtime?: RuntimeSource };
export function parseHarnessOptions(value: unknown, name: string, fields: string[], project: false | "project" = "project") {
  const config = expectRecord(value ?? {}, name);
  const options = parseAgentOptions(config, name, ["resources", "runtime", ...fields]);
  const path = resourcePath(name, config);
  const runtime = parseRuntimeSource(config.runtime, project);
  return { config, options: { ...options, ...(path ? { path } : {}), ...(runtime ? { runtime } : {}) } };
}

type RuntimeAdapter = { installation(harness: string, signal: AbortSignal): Promise<RuntimeInstallation> };

/** Own the attempt lifecycle and lock resource and executable identities independently. */
export abstract class PreparedHarnessSolver<T extends object = {}, Extra extends object = {}> implements Solver {
  protected abstract readonly kind: string;
  protected abstract readonly version: string | undefined;
  protected abstract readonly method: string | undefined;
  private candidate?: ResourceIdentity;
  private resourceFiles: string[] = [];
  private installationIdentity?: string;
  protected harnessVersion: string | undefined;
  private selection?: ProjectSelection<Extra>;
  protected selected?: RuntimeSnapshot<Extra>;
  protected abstract readonly inspectResources: import("../../../runtimes/shared/resource-tree.mjs").InspectResources;
  protected path: string | undefined;
  protected requirePath(): string {
    if (!this.path) throw new RuntimeError("CONFIG_INVALID", this.kind + " requires a resource directory");
    return this.path;
  }
  protected readonly defaults?: (signal: AbortSignal) => Promise<string>;
  constructor(
    private readonly resources: string | undefined,
    protected readonly model: ModelConfig,
    protected readonly auth: RuntimeAuth,
    private readonly adapter?: RuntimeAdapter,
    protected readonly options: HarnessOptions & T = {} as HarnessOptions & T,
    protected readonly network?: import("../../../core/contracts/network.js").NetworkAccess,
  ) {}
  protected get extended() {
    return this.resources !== undefined;
  }
  protected async cleanup(): Promise<void> {}
  async dispose() {
    await Promise.all([
      this.selection?.dispose(),
      this.cleanup(),
    ]);
  }
  protected async select(builder: ProjectBuilder<Extra>, harness: ResourceIdentity["harness"], signal: AbortSignal) {
    if (!this.options.runtime) throw new Error("Missing runtime selection");
    this.selection ??= new ProjectSelection(builder, {
      source: this.options.runtime,
      directory: this.options.configDirectory ?? process.cwd(),
      environment: this.options.environmentName ?? "local",
      network: this.network,
      frozen: this.options.frozen,
    });
    this.selected = await this.selection.get(harness.versionRange, this.path, signal);
    return this.selected.installation;
  }
  protected abstract install(
    harness: ResourceIdentity["harness"],
    signal: AbortSignal,
    lockedVersion?: string,
  ): Promise<RuntimeInstallation>;
  private installation(harness: ResourceIdentity["harness"], signal: AbortSignal, lockedVersion?: string) {
    return this.adapter
      ? this.adapter.installation(this.kind, signal)
      : this.install(harness, signal, lockedVersion);
  }
  requirements(): RuntimeRequirement[] {
    return [
      { name: "node", version: "24.x", platform: "any" },
      { name: "shell", version: "any", platform: "any" },
    ];
  }
  protected validate(_candidate: ResourceIdentity, _policy: SolverToolPolicy) {
    checkAgentLimits(this.kind, { ...this.model, ...this.options.limits });
  }
  protected validateHostedLimits() {
    const harness = this.kind;
    if (this.options.limits?.maxTokens !== undefined && this.model.maxTokens !== undefined)
      throw new RuntimeError(
        "CONFIG_INVALID",
        `${harness}: maxTokens conflicts with the selected service's maxTokens; declare it in one place`,
      );
    for (const field of ["maxTurns", "contextWindow"] as const) {
      if (this.options.limits?.[field] !== undefined)
        throw new RuntimeError(
          "CONFIG_INVALID",
          `${harness} does not allow overriding ${field} through this solver`,
        );
    }
  }
  protected async describe(
    _provenance: RuntimeProvenance,
    _candidate: ResourceIdentity,
    _signal: AbortSignal,
  ): Promise<void> {}
  async provenance(signal: AbortSignal, previous?: RuntimeProvenance): Promise<RuntimeProvenance> {
    signal.throwIfAborted();
    this.path = this.resources ?? await this.defaults?.(signal);
    const files: string[] = [];
    // Reuse the mandatory inventory walk. Do not add fields to the locked installation receipt.
    const identified = await this.inspectResources(this.path, undefined, async path => {
      if (files.length < 257 && /^(?:skills\/.+\/SKILL\.md|(?:extensions|plugins)\/[^/]+\/package\.json|AGENTS\.md|agent\/instructions\.md)$/iu.test(path))
        files.push(path);
    });
    this.resourceFiles = files;
    const policy = pickSolverToolPolicy(this.options);
    if (identified.hasSkills && policy.skills === "disabled")
      throw new TypeError("Skill resources conflict with skills: disabled");
    this.validate(identified, policy);
    const lockedVersion =
      previous?.harness === this.kind &&
      previous.solverResourceContent === (this.extended ? identified.digest : undefined)
        ? previous.harnessVersion
        : undefined;
    const installation = await this.installation(identified.harness, signal, lockedVersion);
    const harnessVersion = this.selected?.version ?? this.version;
    if (harnessVersion !== undefined)
      assertHarnessVersionCompatible(harnessVersion, identified.harness.versionRange);
    const method = this.method;
    const reverified = this.path ? await this.inspectResources(this.path, identified.digest) : identified;
    if (reverified.harness.name !== identified.harness.name || reverified.digest !== identified.digest) {
      throw new RuntimeError("SOURCE_CHANGED", "resources changed while identifying the harness");
    }
    const candidate: ResourceIdentity = {
      ...reverified,
      harness: {
        ...reverified.harness,
        ...(harnessVersion === undefined ? {} : { actualVersion: harnessVersion }),
      },
    };
    signal.throwIfAborted();
    if (this.candidate) sameCandidate(this.candidate, candidate);
    this.candidate = candidate;
    if (this.installationIdentity !== undefined && installation.id !== this.installationIdentity) {
      throw new RuntimeError(
        "SOURCE_CHANGED",
        "solver runtime assets changed after the run was locked",
      );
    }
    this.installationIdentity = installation.id;
    this.harnessVersion = harnessVersion;
    const provenance: RuntimeProvenance = {
      ...(this.extended ? { solverResourceContent: candidate.digest } : {}),
      harness: candidate.harness.name,
      ...(harnessVersion === undefined ? {} : { harnessVersion }),
      installation: installation.id,
      ...(method === undefined ? {} : toolPolicyProvenance(policy, method)),
    };
    if (this.selected !== undefined) {
      const request = this.options.runtime;
      provenance.runtimeSelection =
        request && "source" in request
          ? "local"
          : request && "version" in request
            ? (request.requested ?? "version")
            : "path";
      provenance.runtimeReproducibility =
        provenance.runtimeSelection === "local" || ("locked" in this.selected && !this.selected.locked)
          ? "limited"
          : "locked";
      if (this.selected.artifactMode) provenance.runtimeArtifactMode = this.selected.artifactMode;
      if (this.selected.dependencyIdentity)
        provenance.runtimeDependencyContent = this.selected.dependencyIdentity;
      provenance.runtimeContent = this.selected.identity;
      provenance.runtimeRecipeContent = this.selected.recipeIdentity;
      provenance.runtimeSourceContent = this.selected.sourceIdentity;
      if ("distributionVersion" in this.selected && this.selected.distributionVersion !== undefined)
        provenance.runtimeDistributionVersion = this.selected.distributionVersion;
    }
    await this.describe(provenance, candidate, signal);
    return provenance;
  }

  async runtimeInstallation(signal: AbortSignal): Promise<RuntimeInstallation> {
    if (!this.candidate) await this.provenance(signal);
    const candidate = this.candidate;
    if (candidate === undefined)
      throw new RuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        "Solver did not lock a candidate identity",
      );
    const installation = await this.installation(candidate.harness, signal);
    if (installation.id !== this.installationIdentity)
      throw new RuntimeError(
        "SOURCE_CHANGED",
        "solver runtime assets changed after the run was locked",
      );
    return installation;
  }

  async prepare(session: EnvironmentSession, context: AttemptContext): Promise<PreparedSolver> {
    if (!this.candidate) await this.provenance(context.signal);
    const candidate = this.candidate;

    if (!candidate || !session.runtime)
      throw new RuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        this.kind + " requires an environment-prepared runtime and state directory",
      );
    const scope = this.extended ? "user" : "builtin";
    observeTree(context, candidate, scope, "configured", "yes", this.resourceFiles);
    return this.start(
      {
        network: this.network,
        path: this.path,
        resourceObservations: { scope, files: this.resourceFiles },
        model: modelWithLimits(this.model, this.options.limits ?? {}),
        auth: this.auth,
        options: sessionToolPolicy(this.kind, this.options, session),
        harnessVersion: this.harnessVersion,
      },
      session,
      context,
      candidate,
    );
  }
  protected abstract start(
    input: HarnessPreparation<T>,
    session: EnvironmentSession,
    context: AttemptContext,
    candidate: ResourceIdentity,
  ): Promise<PreparedSolver>;
  async solve(
    _input: PublicTask,
    _session: EnvironmentSession,
    _context: AttemptContext,
  ): Promise<SolveResult> {
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "Solver must be executed through its prepared attempt handle",
    );
  }
}
