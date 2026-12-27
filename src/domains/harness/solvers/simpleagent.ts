import { inspect } from "../../../runtimes/pi/assets/resources.mjs";
import { piDockerRuntime, type piDockerOptions } from "../../../runtimes/pi/runtime.js";
import { uploadCandidate } from "../../../runtimes/shared/candidate-upload.js";
import { cliOutput } from "../../../runtimes/shared/runtime-process.js";
import { parseAgentOptions, type AgentLimits } from "./agent-limits.js";
import { loadAttachments } from "../../../runtimes/multimodal/input.js";
import type { ErrorCode } from "../../../core/errors/registry.js";
import { join, posix } from "node:path";
import { readFile } from "node:fs/promises";

import type { ModelConfig, RuntimeAuth } from "../../../core/contracts/config.js";
import type {
  EnvironmentSession,
  RuntimeInstallation,
  RuntimeRequirement,
} from "../../../core/contracts/environment.js";
import type { SolveResult } from "../contracts/result.js";
import type { PreparedSolver, Solver } from "../contracts/solver.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import type { PublicTask } from "../contracts/task.js";
import { createPiRuntimeInstallation } from "../../../runtimes/pi/package-runtime.js";
import { disposePiResources, stagePiResources, type PiResourcesOptions, type StagedPiResources } from "../../../runtimes/pi/resources.js";
import { piFetchOptions, projectRunnerInput } from "../../../runtimes/pi/protocol.js";
import { consumePiRunner, PiRunnerError } from "../../../runtimes/pi/process.js";
import { parseShellToolPolicy, type ShellToolPolicy } from "../../../runtimes/pi/tool-policy.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { sessionToolPolicy, parseWebToolNames, toolPolicyProvenance, type SolverToolPolicy, type WebToolNames } from "../../../runtimes/shared/solver-tool-policy.js";
import { parseRuntimeSource, type RuntimeSource } from "../../../runtimes/shared/runtime-source.js";
import type { PiSdkSelection } from "../../../runtimes/pi/sdk-source.js";
import { createPrivateState } from "../../../runtimes/shared/native-state.js";

export class SimpleAgentError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "SimpleAgentError";
  }
}

export type SimpleAgentConfig = SolverToolPolicy & AgentLimits & { resources?: PiResourcesOptions & WebToolNames; toolPolicy?: ShellToolPolicy; runtime?: RuntimeSource };

/**
 * Parse the simpleagent solver config. `resources` is optional; without it the
 * solver runs the plain Pi harness. `resources.settings` must survive a JSON
 * round-trip because it is written verbatim into the staged copy.
 */
export function parseSimpleAgentConfig(value: unknown): SimpleAgentConfig {
  const config = expectRecord(value, "simpleagent");
  const policy = parseAgentOptions(config, "simpleagent", ["resources", "toolPolicy", "runtime"]);
  const runtime = parseRuntimeSource(config.runtime, "project");
  const options = {
    ...policy, ...(config.toolPolicy === undefined ? {} : { toolPolicy: parseShellToolPolicy(config.toolPolicy, "simpleagent.toolPolicy") }),
    ...(runtime === undefined ? {} : { runtime }),
  };
  if (config.resources === undefined) return options;
  const resources = expectRecord(config.resources, "simpleagent.resources");
  rejectUnknown(resources, ["path", "settings", "webSearchTools", "webFetchTools"], "simpleagent.resources");
  const parsed: PiResourcesOptions & WebToolNames = {
    ...(resources.path === undefined ? {} : { path: expectNonEmptyString(resources.path, "simpleagent.resources.path") }),
    ...parseWebToolNames(resources, "simpleagent.resources", policy),
  };
  if (resources.settings !== undefined) {
    const settings = expectRecord(resources.settings, "simpleagent.resources.settings");
    try {
      parsed.settings = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
    } catch (error) {
      throw new TypeError(`simpleagent.resources.settings is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!Object.keys(parsed).length) throw new TypeError("Expected SimpleAgent resources or settings");
  return { resources: parsed, ...options };
}

function local(session: EnvironmentSession): boolean {
  return (
    typeof session.metadata === "object" &&
    session.metadata !== null &&
    !Array.isArray(session.metadata) &&
    session.metadata.kind === "local"
  );
}

/**
 * Isolated environments expose the model API at a mapped loopback endpoint;
 * the original configured endpoint stays authoritative in run records.
 */
function mappedModel(session: EnvironmentSession, model: ModelConfig): ModelConfig {
  const mapping = session.modelEndpoint;
  if (!mapping || model.endpoint !== mapping.originEndpoint) return model;
  return { ...model, endpoint: mapping.baseUrl };
}

export class SimpleAgentSolver implements Solver {
  readonly inputModalities = ["text", "image"] as const;
  private staged: Promise<StagedPiResources> | undefined;
  private candidate?: ReturnType<typeof inspect>;

  constructor(
    private readonly model: ModelConfig,
    private readonly auth: RuntimeAuth,
    private readonly resources?: PiResourcesOptions,
    private readonly toolPolicy?: ShellToolPolicy,
    private readonly policy: SolverToolPolicy & WebToolNames = {},
    private readonly selectedSdk?: PiSdkSelection,
    private readonly docker?: ReturnType<typeof piDockerOptions>,
  ) {
    if (resources || Object.keys(policy).length > 0 || selectedSdk !== undefined) {
      this.provenance = async signal => {
        signal.throwIfAborted();
        const staged = await this.stage(signal);
        const resources = staged
          ? { solverResourceContent: (await (this.candidate ??= inspect(staged.resourcePath))).digest }
          : {};
        if (selectedSdk) {
          const selected = await selectedSdk.get(await this.baseInstallation(signal), signal);
          return { ...resources, piSdkVersion: selected.version, runtimeContent: selected.identity,
            ...("artifactMode" in selected ? { runtimeArtifactMode: selected.artifactMode } : {}),
            runtimeRecipeContent: selected.recipeIdentity,
            harness: "pi", runtimeSelection: selected.selection, runtimeDependencyContent: selected.dependencyIdentity,
            runtimeReproducibility: selected.selection === "local" || ("locked" in selected && !selected.locked) ? "limited" : "locked",
            runtimeSourceContent: selected.sourceIdentity, ...toolPolicyProvenance(policy, "pi-sdk") };
        }
        const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
        const { version } = JSON.parse(await readFile(new URL("../package.json", entry), { encoding: "utf8", signal }));
        return { ...resources, piSdkVersion: expectNonEmptyString(version, "Pi SDK version"), ...toolPolicyProvenance(policy, "pi-sdk") };
      };
    }
  }

  readonly provenance?: NonNullable<Solver["provenance"]>;

  async dispose(): Promise<void> {
    try { await disposePiResources(this.staged); }
    finally { await this.selectedSdk?.dispose(); }
  }

  requirements(): RuntimeRequirement[] {
    return [
      { name: "node", version: "24.x", platform: "any" },
      { name: "shell", version: "any", platform: "any" },
    ];
  }

  async runtimeInstallation(signal: AbortSignal): Promise<RuntimeInstallation> {
    const base = await this.baseInstallation(signal);
    return this.selectedSdk === undefined ? base : (await this.selectedSdk.get(base, signal)).installation;
  }

  private baseInstallation(signal: AbortSignal): Promise<RuntimeInstallation> {
    return this.stage(signal).then(staged => this.docker
      ? piDockerRuntime(signal, staged, this.docker.buildWithResources)
      : createPiRuntimeInstallation(signal, staged));
  }

  /** Stage once per command; the Registry releases the copy after all attempts. */
  private stage(signal: AbortSignal): Promise<StagedPiResources | undefined> {
    if (this.resources === undefined) return Promise.resolve(undefined);
    return this.staged ??= stagePiResources(this.resources, signal);
  }

  async prepare(session: EnvironmentSession, context: AttemptContext): Promise<PreparedSolver> {
    const runner = this.runner(session, context.signal);
    const resources = await this.extensions(session, context.signal);
    return {
      solve: (input, solveContext) => this.execute(input, session, runner, solveContext, resources),
    };
  }

  async solve(input: PublicTask, session: EnvironmentSession, context: AttemptContext): Promise<SolveResult> {
    const prepared = await this.prepare(session, context);
    return prepared.solve(input, context);
  }

  private runner(session: EnvironmentSession, signal: AbortSignal): string {
    signal.throwIfAborted();
    const runtime = session.runtime;
    if (
      !runtime ||
      typeof runtime.root !== "string" ||
      runtime.root === "" ||
      typeof runtime.identity !== "string" ||
      runtime.identity === ""
    ) {
      throw new SimpleAgentError("ENV_RUNTIME_INSTALL_FAILED", "simpleagent requires an environment-prepared runtime");
    }
    return local(session)
      ? join(runtime.root, "dist", "runtimes", "pi", "runner.js")
      : posix.join(runtime.root, "dist", "runtimes", "pi", "runner.js");
  }

  private async extensions(session: EnvironmentSession, signal: AbortSignal) {
    const staged = await this.stage(signal);
    if (staged === undefined) return {};
    const runtime = session.runtime;
    if (!runtime || typeof runtime.root !== "string" || runtime.root === "") {
      throw new SimpleAgentError("ENV_RUNTIME_INSTALL_FAILED", "simpleagent requires an environment-prepared runtime");
    }
    const joinTarget = local(session) ? join : posix.join;
    let piResourcesDir = joinTarget(runtime.root, "resources");
    if (!local(session)) {
      const candidate = await (this.candidate ??= inspect(staged.resourcePath));
      piResourcesDir = await uploadCandidate(session, staged.resourcePath, inspect, candidate, signal);
      // SimpleAgent reads the original layout directly and has no Pi installation step.
      await cliOutput(session.start.bind(session), {
        executable: "node", cwd: runtime.root, env: {}, inheritEnv: false, input: null,
        args: ["-e", "import('./pi/assets/resources.mjs').then(({inspect}) => inspect(process.argv[1], process.argv[2]))",
          piResourcesDir, candidate.digest],
      }, signal);
    }
    const extensions = staged.entries.map(entry => joinTarget(piResourcesDir, entry));
    return { piResourcesDir, ...(extensions.length ? { extensions } : {}) };
  }

  private async execute(
    input: PublicTask,
    session: EnvironmentSession,
    runner: string,
    context: AttemptContext,
    resources: { piResourcesDir?: string; extensions?: string[] },
  ): Promise<SolveResult> {
    if (this.resources === undefined && this.policy.subagent === "disabled") {
      context.warning?.({
        code: "CONFIG_INVALID",
        message: "simpleagent: subagent: disabled has no built-in capability to turn off. The policy still applies to workspace extensions.",
      });
    }
    const toolAccess = sessionToolPolicy("simpleagent", this.policy, session);
    const runnerInput = projectRunnerInput({
      ...(input.attachments?.length ? { media: await loadAttachments(input, session, context) } : {}),
      key: context.key,
      input,
      model: mappedModel(session, this.model),
      auth: this.auth,
      workdir: session.workdir,
      outputDir: session.executionOutputDir,
      ...(this.toolPolicy === undefined ? {} : { toolPolicy: this.toolPolicy }),
      toolAccess,
      ...piFetchOptions(toolAccess, session.executionNetwork),
      ...resources,
    });
    const native = await createPrivateState(session, context.signal);
    try {
      const handle = await session.start(
        {
          executable: local(session) ? process.execPath : "node",
          args: [runner],
          cwd: session.workdir,
          env: { ...native.env, PI_CODING_AGENT_DIR: native.env.XDG_CONFIG_HOME },
          input: Buffer.from(`${JSON.stringify(runnerInput)}\n`, "utf8"),
        },
        context.signal,
      );
      return await consumePiRunner(handle, this.auth.value, join(context.paths.execution, "stderr.log"), context.signal, context.warning, context.activity);
    } catch (error) {
      if (error instanceof PiRunnerError) throw new SimpleAgentError(error.code, error.message.replace(`${error.code}: `, ""), { cause: error });
      throw error;
    } finally {
      await native.release();
    }
  }
}
