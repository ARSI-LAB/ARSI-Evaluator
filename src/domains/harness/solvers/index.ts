import { access } from "node:fs/promises";
import { AgentBundleSolver, parseAgentBundleConfig } from "./agentbundle.js";
import { bundleRuntimeInput, inspectBundleHarness } from "../../../runtimes/agentbundle/harness-source.js";
import {solverCapabilities} from "./capabilities.js";
import { boundEnginePath, boundResourcePath, withNativeResources } from "./runtime-resources.js";
import type { SolverSource } from "../../../runtimes/shared/solver-source.js";
import {
  boundSkills, validateSnapshot,
  resourcePath,
  solverResourceRoles,
  withSkillSnapshot,
  type SkillSnapshot,
} from "./resources.js";
import { solverContract } from "../contracts.js";
import { frozenSource } from "../../../runtimes/shared/latest.js";

import { resolve } from "node:path";
import { modelWithLimits, type AgentLimits } from "./agent-limits.js";
import { pickSolverToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import type { Context } from "@deepseek-ai/cordis";
import { SimpleAgentSolver, parseSimpleAgentConfig } from "./simpleagent.js";
import { ChoiceLogprobsSolver, parseChoiceLogprobsConfig } from "./choice-logprobs.js";
import type { HarnessConfig, HarnessOptions } from "./prepared-harness.js";
import { PiSolver, parsePiConfig } from "./pi.js";

import { bindComponentService, type PluginFactoryContext } from "../../../core/contracts/plugin.js";
import { CodexSolver, parseCodexConfig } from "./codex.js";
import { ClaudeCodeSolver, parseClaudeCodeConfig } from "./claudecode.js";
import { ZCodeSolver, parseZCodeConfig } from "./zcode.js";
import { TraeSolver, parseTraeConfig } from "./trae.js";
import { CodeBuddySolver, parseCodeBuddyConfig } from "./codebuddy.js";
import { QwenCodeSolver, parseQwenCodeConfig } from "./qwencode.js";
import { KimiCodeSolver, parseKimiCodeConfig } from "./kimicode.js";
import { MiniMaxCodeSolver, parseMiniMaxCodeConfig } from "./minimaxcode.js";
import { OpenCodeSolver, parseOpenCodeConfig } from "./opencode.js";
import type { Solver } from "../contracts/solver.js";
import type { SolverRuntimeInspection } from "../../../core/contracts/experiment-commands.js";
import {
  inspectNativeSolver,
  nativeRuntimeInput,
  createNativeRuntimeProvider,
  type NativeRuntimeProvider,
  splitRuntimeConfig,
  type NativeSolverName,
} from "../../../runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../../runtimes/shared/runtime-source.js";
import { inspectPiSdk, piRuntimeInput, PiSdkSelection } from "../../../runtimes/pi/sdk-source.js";

function solverArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = bindComponentService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

function registerNativeSolver<T extends AgentLimits>(
  ctx: Context,
  name: NativeSolverName,
  validate: (value: unknown) => T,
  create: (
    config: T,
    runtime: PluginFactoryContext,
    provider?: NativeRuntimeProvider,
    skills?: SkillSnapshot,
  ) => Solver,
): void {
  ctx.evaluator.registerComponent(
    solverContract,
    name,
    (value) => {
      const { runtime, config } = splitRuntimeConfig(value, name);
      const path = resourcePath(name, config);
      const { resources: _resources, ...options } = config;
      return { path, config: validate(options), source: parseRuntimeSource(runtime, true) };
    },
    async ({ path, config, source }, runtime) => {
      // Fixed binary releases can use the packaged lock without any archived
      // engine input. A skills-only payload must never be read as a release lock.
      const { solverRuntimeBinding, ...base } = runtime;
      const onlySkills = solverRuntimeBinding?.entry === "runtime/resources";
      const engine = onlySkills ? base : runtime;
      const resolved = await frozenSource(source, onlySkills ? undefined : solverRuntimeBinding?.path, name);
      const provider = resolved && createNativeRuntimeProvider(name, resolved, engine, { ...config });
      if (provider) ctx.effect(() => () => provider.dispose(), name + " selected runtime");
      return create(
        config,
        runtime,
        provider,
        validateSnapshot(await boundSkills(runtime.solverRuntimeBinding, path, runtime.configDirectory, runtime.signal),name,{...config}),
      );
    },
    {
      solverRuntimeInput: async (config, directory, signal, network, environment) => {
        const path = resourcePath(name, config);
        const input = await nativeRuntimeInput(
          name,
          parseRuntimeSource(config.runtime, true),
          directory,
          signal,
          network,
          environment,
          config,
        );
        return withSkillSnapshot(input, path, directory, signal);
      },
    },
    {
      inspectRuntime: async ({ source, config }, context) => ({
        capabilities:solverCapabilities(name),
        ...(await inspectNativeSolver(name, source, context, { ...config })),
        ...(solverResourceRoles(name).length ? { resourceRoles: solverResourceRoles(name) } : {}),
      }),
      async doctor({ path,config }, { directory, signal, check }) {
        if (path) await check("Solver resources", async () => validateSnapshot(await boundSkills(undefined, path, directory, signal), name,{...config}));
      },
    },
  );
}

function inspectBuiltin(kind: "builtin" | "remote") {
  return async (): Promise<SolverRuntimeInspection> => ({ source: "default", kind, status: "recognized",capabilities:solverCapabilities("choice-logprobs") });
}

function subscriptionArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = runtime.nativeSolver ?? bindComponentService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

function registerPrepared<T extends HarnessConfig>(
  ctx: Context,
  parse: (value: unknown) => T,
  Constructor: {
    readonly source: SolverSource;
    new (
      path: string | undefined,
      model: import("../../../core/contracts/config.js").ModelConfig,
      auth: import("../../../core/contracts/config.js").RuntimeAuth,
      adapter: undefined,
      options: HarnessOptions & Omit<T, "runtime" | "path" | "maxTokens" | "maxTurns" | "contextWindow">,
      network: PluginFactoryContext["network"],
    ): Solver & { dispose(): Promise<void> };
  },
  bind: (config: T, runtime: PluginFactoryContext) => T = (config) => config,
  defaults?: (signal: AbortSignal) => Promise<string>,
) {
  const { source: adapter } = Constructor;
  const { name: kind, inspectResources } = adapter;
  ctx.evaluator.registerComponent(
    solverContract,
    kind,
    parse,
    async (config, runtime) => {
      const { path, runtime: source, maxTokens, maxTurns, contextWindow, ...extra } = bind(config, runtime);
      const engine = boundEnginePath(runtime.solverRuntimeBinding);
      const selected = await frozenSource(source, engine, kind);
      const bound = bindComponentService(runtime);
      const solver = new Constructor(
        path ? boundResourcePath(runtime.solverRuntimeBinding, path, runtime.configDirectory) : undefined,
        bound.model,
        bound.auth,
        undefined,
        {
          ...extra,
          ...pickSolverToolPolicy(config),
          limits: {
            ...(maxTokens ? { maxTokens } : {}),
            ...(maxTurns ? { maxTurns } : {}),
            ...(contextWindow ? { contextWindow } : {}),
          },
          environmentName: runtime.environmentName ?? "local",
          ...(selected
            ? {
                runtime: selected,
                configDirectory: runtime.configDirectory,
                ...(engine ? { frozen: engine } : {}),
              }
            : {}),
        },
        runtime.network,
      );
      ctx.effect(() => () => solver.dispose(), kind + " runtime");
      return solver;
    },
    {
      solverRuntimeInput: async (config, directory, signal, network, environment) => {
        const parsed = parse(config);
        return withNativeResources(inspectResources, parsed.path, directory, signal, async (resources) =>
          adapter.input({
            resources: resources ?? await defaults?.(signal),
            source: parsed.runtime,
            directory, signal, network, environment,
          }));
      },
    },
    {
      inspectRuntime: async (config, { experiment, directory, environment, signal }) => ({
        capabilities:solverCapabilities(kind),
        ...(await adapter.inspect({
          resources: config.path ?? await defaults?.(signal),
          source: config.runtime,
          directory,
          env: environment,
          environment: experiment.environment.name,
          signal,
          policy: pickSolverToolPolicy(config),
        })),
        resourceRoles: solverResourceRoles(kind),
      }),
      async doctor({ path }, { directory, check }) {
        if (path) await check("Solver resources", () => inspectResources(resolve(directory, path)));
      },
    },
  );
}
export function apply(ctx: Context): void {
  registerNativeSolver(
    ctx,
    "qwencode",
    parseQwenCodeConfig,
    (config, runtime, provider, skills) =>
      new QwenCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "kimicode",
    parseKimiCodeConfig,
    (config, runtime, provider, skills) =>
      new KimiCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "minimaxcode",
    parseMiniMaxCodeConfig,
    (config, runtime, provider, skills) =>
      new MiniMaxCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "opencode",
    parseOpenCodeConfig,
    (config, runtime, provider, skills) =>
      new OpenCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "claudecode",
    parseClaudeCodeConfig,
    (config, runtime, provider, skills) =>
      new ClaudeCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "codex",
    parseCodexConfig,
    (config, runtime, provider, skills) =>
      new CodexSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "zcode",
    parseZCodeConfig,
    (config, runtime, provider, skills) =>
      new ZCodeSolver(...subscriptionArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "trae",
    parseTraeConfig,
    (config, runtime, provider, skills) => new TraeSolver(...solverArgs(runtime, config), provider, skills),
  );
  registerNativeSolver(
    ctx,
    "codebuddy",
    parseCodeBuddyConfig,
    (config, runtime, provider, skills) =>
      new CodeBuddySolver(...solverArgs(runtime, config), provider, skills),
  );
  ctx.evaluator.registerComponent(
    solverContract,
    "choice-logprobs",
    parseChoiceLogprobsConfig,
    (config, runtime) => {
      const { model, auth } = bindComponentService(runtime);
      return new ChoiceLogprobsSolver(config, model, auth, runtime.environmentName);
    },
    undefined,
    { inspectRuntime: inspectBuiltin("builtin") },
  );

  ctx.evaluator.registerComponent(solverContract,
    "agentbundle",
    parseAgentBundleConfig,
    async (config, runtime) => {
      const selected = await frozenSource(config.runtime, runtime.solverRuntimeBinding?.path);
      const bound = bindComponentService(runtime);
      const solver = new AgentBundleSolver(runtime.resolvePath(config.path), bound.model, bound.auth, undefined, {
        limits: {
          ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
          ...(config.maxTurns === undefined ? {} : { maxTurns: config.maxTurns }),
          ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
        },
        environmentName: runtime.environmentName ?? "local",
        ...(selected === undefined ? {} : { runtime: selected, configDirectory: runtime.configDirectory,
          ...(runtime.solverRuntimeBinding ? { frozen: runtime.solverRuntimeBinding.path } : {}) }),
        ...pickSolverToolPolicy(config),
        ...(config.dshhome === undefined ? {} : { dshhome: runtime.resolvePath(config.dshhome) }),
        ...(config.dshprofile === undefined ? {} : { dshprofile: config.dshprofile }),
        ...(config.hermeshome === undefined ? {} : { hermeshome: runtime.resolvePath(config.hermeshome) }),
        ...(config.jiuwenswarmTimeoutSeconds === undefined ? {} : { jiuwenswarmTimeoutSeconds: config.jiuwenswarmTimeoutSeconds }),
        ...(config.pi === undefined ? {} : { pi: config.pi }),
        ...(config.dify === undefined ? {} : { dify: {
          ...config.dify,
          ...(config.dify.registryPath === undefined ? {} : { registryPath: runtime.resolvePath(config.dify.registryPath) }),
        } }),
      }, runtime.network);
      ctx.effect(() => () => solver.dispose(), "AgentBundle staging lifecycle");
      return solver;
    },
    { solverRuntimeInput: (config, directory, signal, network, environment) => {
      const parsed = parseAgentBundleConfig(config);
      return bundleRuntimeInput(parsed.path, parsed.runtime, directory, signal, network, environment);
    } },
    { inspectRuntime: (config, { experiment, directory, environment, signal }) =>
      inspectBundleHarness(resolve(directory, config.path), config.runtime, directory, environment, experiment.environment.name, signal,
        pickSolverToolPolicy(config)),
    async doctor(config, { experiment, directory, check }) {
      if (experiment.scheduler.name !== "ray") await check("AgentBundle path", () => access(resolve(directory, config.path)));
    } },
  );
  registerPrepared(ctx, parsePiConfig, PiSolver);
  ctx.evaluator.registerComponent(
    solverContract,
    "simpleagent",
    parseSimpleAgentConfig,
    async (config, runtime) => {
      const engine = boundEnginePath(runtime.solverRuntimeBinding);
      const selected = await frozenSource(config.runtime, engine, "pi");
      const bound = bindComponentService(runtime);
      const solver = new SimpleAgentSolver(
        modelWithLimits(bound.model, config),
        bound.auth,
        config.resources === undefined
          ? undefined
          : {
              ...(config.resources.path === undefined ? {} : {
                path: boundResourcePath(runtime.solverRuntimeBinding, config.resources.path, runtime.configDirectory),
              }),
              ...(config.resources.settings === undefined ? {} : { settings: config.resources.settings }),
            },
        config.toolPolicy,
        {
          ...pickSolverToolPolicy(config),
          ...(config.resources?.webSearchTools === undefined
            ? {}
            : { webSearchTools: config.resources.webSearchTools }),
          ...(config.resources?.webFetchTools === undefined
            ? {}
            : { webFetchTools: config.resources.webFetchTools }),
        },
        selected === undefined
          ? undefined
          : new PiSdkSelection(
              selected,
              runtime.configDirectory,
              runtime.network,
              engine,
            ),
      );
      ctx.effect(() => () => solver.dispose(), "simpleagent staging lifecycle");
      return solver;
    },
    {
      solverRuntimeInput: (config, directory, signal, network) => {
        const parsed = parseSimpleAgentConfig(config);
        return withNativeResources(PiSolver.source.inspectResources, parsed.resources?.path, directory, signal, () =>
          piRuntimeInput(parsed.runtime, directory, signal, network));
      },
    },
    {
      inspectRuntime: async (config, { directory, environment, experiment }) =>
        ({...(await inspectPiSdk(config.runtime, directory, environment, experiment.environment.name)),capabilities:solverCapabilities("simpleagent")}),
      async doctor({ resources }, { directory, check }) {
        const path = resources?.path;
        if (path) await check("Solver resources", () => PiSolver.source.inspectResources(resolve(directory, path)));
      },
    },
  );
}
