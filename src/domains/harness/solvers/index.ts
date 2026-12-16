import { solverContract } from "../contracts.js";
import { frozenSource } from "../../../runtimes/shared/latest.js";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { modelWithLimits, type AgentLimits } from "./agent-limits.js";
import { pickSolverToolPolicy } from "../../../core/validation/solver-tool-policy.js";
import type { Context } from "@deepseek-ai/cordis";
import { SimpleAgentSolver, parseSimpleAgentConfig } from "./simpleagent.js";
import { ChoiceLogprobsSolver, parseChoiceLogprobsConfig } from "./choice-logprobs.js";
import { AgentBundleSolver, parseAgentBundleConfig } from "./agentbundle.js";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { bindComponentService, type PluginFactoryContext } from "../../../core/contracts/plugin.js";
import { CodexSolver, parseCodexConfig } from "./codex.js";
import { ClaudeCodeSolver, parseClaudeCodeConfig } from "./claudecode.js";
import { ZCodeSolver, parseZCodeConfig } from "./zcode.js";
import { TraeSolver, parseTraeConfig } from "./trae.js";
import { CodeBuddySolver, parseCodeBuddyConfig } from "./codebuddy.js";
import { NativeCodeSolver, parseNativeCodeConfig } from "./native-code.js";
import type { Solver } from "../contracts/solver.js";
import type { SolverRuntimeInspection } from "../../../core/contracts/experiment-commands.js";
import { inspectNativeSolver, nativeRuntimeInput, createNativeRuntimeProvider, type NativeRuntimeProvider, splitRuntimeConfig, type NativeSolverName } from "../../../runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../../runtimes/shared/runtime-source.js";
import { bundleRuntimeInput, inspectBundleHarness } from "../../../runtimes/agentbundle/harness-source.js";
import { inspectPiSdk, piRuntimeInput, PiSdkSelection } from "../../../runtimes/pi/sdk-source.js";

function solverArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = bindComponentService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

function registerNativeSolver<T extends AgentLimits>(ctx: Context, name: NativeSolverName, validate: (value: unknown) => T,
  create: (config: T, runtime: PluginFactoryContext, provider?: NativeRuntimeProvider) => Solver): void {
  ctx.evaluator.registerComponent(solverContract, name, value => {
    const { runtime, config } = splitRuntimeConfig(value, name);
    return { config: validate(config), source: parseRuntimeSource(runtime, true) };
  }, async ({ config, source }, runtime) => {
    const resolved = await frozenSource(source, runtime.solverRuntimeBinding?.path, name);
    const provider = resolved && createNativeRuntimeProvider(name, resolved, runtime, { ...config });
    if (provider) ctx.effect(() => () => provider.dispose(), name + " selected runtime");
    return create(config, runtime, provider);
  }, { solverRuntimeInput: (config, directory, signal, network, environment) =>
    nativeRuntimeInput(name, parseRuntimeSource(config.runtime, true), directory, signal, network, environment, config) }, {
    inspectRuntime: ({ source, config }, context) => inspectNativeSolver(name, source, context, { ...config }),
  });
}

function inspectBuiltin(kind: "builtin" | "remote") {
  return async (): Promise<SolverRuntimeInspection> => ({ source: "default", kind, status: "recognized" });
}

function subscriptionArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = runtime.nativeSolver ?? bindComponentService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

export function apply(ctx: Context): void {
  for (const name of ["qwencode", "kimicode", "minimaxcode", "opencode"] as const) {
    registerNativeSolver(ctx, name, value => parseNativeCodeConfig(name, value),
      (config, runtime, provider) => new NativeCodeSolver(name, ...subscriptionArgs(runtime, config), provider));
  }
  registerNativeSolver(ctx, "claudecode", parseClaudeCodeConfig, (config, runtime, provider) => new ClaudeCodeSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "codex", parseCodexConfig, (config, runtime, provider) => new CodexSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "zcode", parseZCodeConfig, (config, runtime, provider) => new ZCodeSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "trae", parseTraeConfig, (config, runtime, provider) => new TraeSolver(...solverArgs(runtime, config), provider));
  registerNativeSolver(ctx, "codebuddy", parseCodeBuddyConfig, (config, runtime, provider) => new CodeBuddySolver(...solverArgs(runtime, config), provider));
  ctx.evaluator.registerComponent(solverContract, "choice-logprobs", parseChoiceLogprobsConfig, (config, runtime) => {
    const { model, auth } = bindComponentService(runtime);
    return new ChoiceLogprobsSolver(config, model, auth, runtime.environmentName);
  }, undefined, { inspectRuntime: inspectBuiltin("builtin") });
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
  ctx.evaluator.registerComponent(solverContract,
    "simpleagent",
    parseSimpleAgentConfig,
    async (config, runtime) => {
      const selected = await frozenSource(config.runtime, runtime.solverRuntimeBinding?.path, "pi");
      const bound = bindComponentService(runtime);
      const solver = new SimpleAgentSolver(
        modelWithLimits(bound.model, config),
        bound.auth,
        config.bundle === undefined
          ? undefined
          : {
              path: runtime.resolvePath(config.bundle.path),
              ...(config.bundle.settings === undefined ? {} : { settings: config.bundle.settings }),
            },
        config.toolPolicy,
        {
          ...pickSolverToolPolicy(config),
          ...(config.bundle?.webSearchTools === undefined ? {} : { webSearchTools: config.bundle.webSearchTools }),
          ...(config.bundle?.webFetchTools === undefined ? {} : { webFetchTools: config.bundle.webFetchTools }),
        },
        selected === undefined ? undefined : new PiSdkSelection(selected, runtime.configDirectory, runtime.network, runtime.solverRuntimeBinding?.path),
      );
      ctx.effect(() => () => solver.dispose(), "simpleagent staging lifecycle");
      return solver;
    },
    { solverRuntimeInput: (config, directory, signal, network) => piRuntimeInput(parseRuntimeSource(config.runtime), directory, signal, network) },
    { inspectRuntime: (config, { directory, environment, experiment }) => inspectPiSdk(config.runtime, directory, environment, experiment.environment.name) },
  );
}
