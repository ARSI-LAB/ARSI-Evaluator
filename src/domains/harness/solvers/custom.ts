import { mergeServers,solverCapabilities } from "./capabilities.js";
import { saveFile } from "./resource-files.js";
import { snapshotFiles, validateSnapshot } from "./resources.js";
import { TrajectoryWriter } from "../../../core/artifacts/trajectory.js";
import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Context } from "@deepseek-ai/cordis";
import { solverContract } from "../contracts.js";
import type { PublicTask } from "../contracts/task.js";
import type { Solver } from "../contracts/solver.js";
import type { AttemptContext } from "../../../core/contracts/component.js";
import type { EnvironmentSession, RuntimeInstallation } from "../../../core/contracts/environment.js";
import { bindComponentService, type PluginFactoryContext } from "../../../core/contracts/plugin.js";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { fingerprintConfig } from "../../../core/results/run-manifest.js";
import { runtimeInventory } from "../../../infrastructure/runtime-installation/install.js";
import { runtimeProcessEnvironment } from "../../../infrastructure/process/local.js";
import { runtimeOperations } from "./runtime-operations.js";
import { customInput, inspectCustomRuntime, installationFor, launch, parseCustomRuntime } from "../../../runtimes/custom/runtime.js";
import { packagePortable, verifiedArtifact } from "../../../runtimes/shared/portable-project.js";
import { pathEntries, snapshotFiles as runtimeSnapshotFiles } from "../../../runtimes/shared/runtime-source.js";
import { consume, parseInvocation } from "../../../runtimes/custom/protocol.js";
import {
  resourcePath,
  boundSkills,
  skillProvenance,
  solverResourceRoles,
  withSkillSnapshot,
  type SkillSnapshot,
} from "./resources.js";
import { createPrivateState } from "../../../runtimes/shared/native-state.js";

function parseCustomConfig(value: unknown) {
  const config = expectRecord(value, "custom");
  rejectUnknown(config, ["runtime", "invocation", "resources"], "custom");
  return {
    runtime: parseCustomRuntime(config.runtime),
    invocation: parseInvocation(config.invocation),
    resources: resourcePath("custom", config),
  };
}
type Config = ReturnType<typeof parseCustomConfig>;

export class CustomSolver implements Solver {
  private readonly service;
  private pending?: Promise<RuntimeInstallation>;
  private artifactIdentity?: Awaited<ReturnType<typeof verifiedArtifact>>["identity"];
  constructor(
    private readonly config: Config,
    private readonly factory: PluginFactoryContext,
    private readonly skills?: SkillSnapshot,
  ) {
    this.service = config.invocation.modelEnv ? bindComponentService(factory) : undefined;
  }

  requirements() {
    return [];
  }

  runtimeInstallation(signal: AbortSignal) {
    return (this.pending ??= this.prepareInstallation(signal));
  }

  private async prepareInstallation(signal: AbortSignal) {
    const { runtime } = this.config;
    const environment = this.factory.environmentName ?? "local";
    const frozen = this.factory.solverRuntimeBinding?.path;
    if (runtime.portable) {
      const artifact = await verifiedArtifact(runtime, frozen, environment, signal);
      this.artifactIdentity = artifact.identity;
      return installationFor(runtime, artifact.input, environment);
    }
    return installationFor(runtime, await customInput(runtime, this.factory.configDirectory, signal, frozen), environment);
  }

  async provenance(signal: AbortSignal) {
    const installation = await this.runtimeInstallation(signal);
    const { identity } = await runtimeInventory(installation, "source", signal);
    const {
      runtime: { entry, build },
      invocation,
    } = this.config;
    return {
      harness: "custom",
      runtimeSelection: "path",
      runtimeKind: entry ? "checkout" : "binary",
      runtimeContent: identity,
      runtimeSourceContent: identity,
      runtimeRecipeContent: fingerprintConfig({ entry: entry ?? null, build, invocation }),
      // A frozen executable can still depend on a shebang interpreter, loader or host libraries.
      runtimeReproducibility: this.artifactIdentity && this.factory.environmentName === "docker" ? "locked" : "limited",
      ...(this.artifactIdentity ? { runtimeArtifactMode: "portable" } :
        build.length ? { runtimeArtifactMode: "built-on-target" } : {}),
      ...this.artifactIdentity,
      ...skillProvenance(this.skills),
    };
  }

  async solve(task: PublicTask, session: EnvironmentSession, context: AttemptContext) {
    const { paths, signal, key } = context;
    signal.throwIfAborted();
    const writer = new TrajectoryWriter(join(paths.execution, "trajectory.json"), key);
    const events = join(paths.execution, "session.jsonl");
    try {
      await writer.append("start", { solver: "custom", prompt: task.prompt });
      await writeFile(events, JSON.stringify({ event: "start", unitId: task.id }) + "\n", { mode: 0o600, signal });
      const result = await this.execute(task, session, signal);
      if (result.usage.totalTokens !== null) await writer.append("usage", { ...result.usage, authoritative: true }, true);
      await writer.append("end", { status: "completed", finalText: result.finalText });
      await writeFile(events, JSON.stringify({ event: "end", finalText: result.finalText }) + "\n", {
        flag: "a",
        signal,
      });
      return result;
    } catch (error) {
      await writer.append("error", { message: signal.aborted ? "Custom solve cancelled" : "Custom solve failed" });
      throw error;
    } finally {
      await writer.close();
    }
  }

  private async execute(task: PublicTask, session: EnvironmentSession, signal: AbortSignal) {
    const location = session.runtime;
    if (!location?.stateRoot) throw new Error("Custom program requires an installed runtime");
    const path = location.persistent ? join : posix.join;
    const { runtime, invocation } = this.config;
    const installation = await this.runtimeInstallation(signal);
    const entry = launch(runtime, location.root, path, installation.files[0]!.target);
    const env: Record<string, string> = location.persistent
      ? runtimeProcessEnvironment()
      : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
    if (location.persistent && entry.executable === "node") entry.executable = process.execPath;
    if (location.persistent && process.platform === "win32" && ["python", "python3"].includes(entry.executable)) {
      const python = (await pathEntries([entry.executable], env)).find((file) => file.toLowerCase().endsWith(".exe"));
      if (!python) throw new Error("Missing interpreter on PATH: " + entry.executable);
      entry.executable = python;
    }
    env.ARSI_PROJECT_DIR = location.root;
    env.PYTHONDONTWRITEBYTECODE = "1";
    if (this.service) {
      const { auth, model } = this.service;
      const mapping = session.modelEndpoint;
      env.MODEL_NAME = model.name;
      if (model.endpoint)
        env.MODEL_ENDPOINT = mapping?.originEndpoint === model.endpoint ? mapping.baseUrl : model.endpoint;
      env.MODEL_API_KEY = auth.value;
    }
    const dir = path(location.stateRoot, "skills-" + randomUUID());
    const native = await createPrivateState(session, signal);
    Object.assign(env, native.env, { ARSI_STATE_DIR: native.state });
    try {
      if (this.skills) {
        env.ARSI_RESOURCES_DIR=dir;
        if(this.skills.skills.length)env.ARSI_SKILLS_DIR=path(dir,"skills");
        if(this.skills.native)env.ARSI_NATIVE_CONFIG=path(dir,"native","config.json");
        if(this.skills.extra?.some(f=>f.path.startsWith("plugins/")))env.ARSI_PLUGINS_DIR=path(dir,"plugins");
        const temporary=await mkdtemp(join(tmpdir(),"custom-resources-"));
        try{
          for(const resource of snapshotFiles(this.skills)){
            const file=await saveFile(temporary,resource,signal);
            await session.upload(file,path(dir,resource.path),signal);
          }
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
      const servers=mergeServers(task.mcpServers,this.skills?.servers);
      if(servers.length)env.ARSI_MCP_SERVERS=JSON.stringify(servers);
      const input =
        invocation.input === "json"
          ? JSON.stringify({ id: task.id, prompt: task.prompt, payload: task.payload })
          : task.prompt;
      const handle = await session.start(
        {
          executable: entry.executable,
          args: [...entry.args, ...invocation.args.map((arg) => (arg === "{task}" ? task.prompt : arg))],
          input: invocation.input === "args" ? null : Buffer.from(input + "\n"),
          cwd: session.workdir,
          env,
          ...(this.service ? { privateEnv: ["MODEL_API_KEY"] } : {}),
          inheritEnv: false,
          outputBufferBytes: null,
        },
        signal,
      );
      return await consume(handle, invocation.output, signal, this.service?.auth.value);
    } finally {
      try {
        if (this.skills && location.persistent) await rm(dir, { recursive: true, force: true });
      } finally { await native.release(); }
    }
  }
}

export function registerCustom(ctx: Context) {
  ctx.evaluator.registerComponent(
    solverContract,
    "custom",
    parseCustomConfig,
    async (config, runtime) =>
      new CustomSolver(
        config,
        runtime,
        validateSnapshot(await boundSkills(runtime.solverRuntimeBinding, config.resources, runtime.configDirectory, runtime.signal),"custom"),
      ),
    {
      async solverRuntimeInput(raw, directory, signal, _network, environment) {
        const { runtime, resources } = parseCustomConfig(raw);
        const input = await customInput(runtime, directory, signal);
        return withSkillSnapshot(await packagePortable(runtime, input, environment, signal), resources, directory, signal);
      },
    },
    {
      runtime: runtimeOperations({
        async resolve({ directory, environment, signal, platform, solver, candidateSource }, config) {
          // Full Recipes can supply their source as an Application artifact. Validate commands
          // here and inspect the files when the caller binds the materialized candidate.
          const pending = candidateSource && config.path === undefined;
          const runtime = parseCustomRuntime(pending ? { ...config, path: "." } : config);
          parseInvocation(solver.config?.invocation);
          if (pending) {
            if (!runtime.entry) throw new TypeError("A custom source candidate requires runtime.entry");
            return { inspection: describeCustom(runtime) };
          }
          await inspectCustomRuntime(runtime, directory, environment, signal, platform);
          return { inspection: describeCustom(runtime), path: runtime.path,
            inventory: () => runtimeSnapshotFiles(runtime.path, signal, false, runtime.build.length ? undefined : runtime.portable?.files) };
        },
      }),
      async inspectRuntime({ runtime }, context) {
        const { name, config } = context.experiment.environment;
        await inspectCustomRuntime(runtime, context.directory, name, context.signal,
          typeof config.platform === "string" ? config.platform : undefined, context.environment);
        return describeCustom(runtime);
      },
      async doctor({ resources, runtime }, { directory, signal, check, experiment }) {
        await check("Custom runtime", () => inspectCustomRuntime(runtime, directory, experiment.environment.name, signal));
        if (resources) await check("Custom skills", () => boundSkills(undefined, resources, directory, signal));
      },
    },
  );
}

function describeCustom(runtime: Config["runtime"]): import("../../../core/contracts/experiment-commands.js").SolverRuntimeInspection {
  return {
    harness: "custom",
    capabilities:solverCapabilities("custom"),
    source: "path",
    kind: runtime.entry ? "checkout" : "binary",
    status: "recognized",
    reproducibility: runtime.portable ? "pending" : "limited",
    preparation: runtime.build.length ? "build" : "copy",
    resourceRoles: solverResourceRoles("custom"),
  };
}
