import { NetworkRuntime } from "../../infrastructure/network/runtime.js";
import { resolve } from "node:path";

import { assertServiceBindings } from "../../core/policies/service-bindings.js";
import { type LoadedConfig } from "../../config/loaded.js";
import { runtimeSelection } from "../../core/policies/service-bindings.js";
import type { UnitSource } from "../../core/contracts/protocol.js";
import { bindProtocol } from "../../core/execution/bind-protocol.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { RunComponents } from "../../core/contracts/components.js";
import type { PluginRegistry } from "./open-registry.js";
import type { PluginFactoryContext } from "../../core/contracts/plugin.js";
import type { PluginActivation } from "../../core/contracts/plugin-extension.js";
import { fingerprintImageConfig } from "../../core/policies/image-config.js";
import type { ConfigTransportLookup, SolverRuntimeBinding } from "../../core/contracts/config-transport.js";
import { prepareRaySolverRuntime, retainRunSolverRuntime } from "../../infrastructure/ray/solver-runtime-input.js";

export type RunComponentOptions = {
  nativeSolver?: import("../../core/contracts/plugin.js").NativeSolverBinding;
  plugins?: PluginActivation[];
  signal?: AbortSignal;
  solverRuntimeBinding?: SolverRuntimeBinding;
  /** Only the submitting process may resolve a moving release. */
  prepareRuntime?: boolean;
  resumeDirectory?: string;
};

export function createPluginRuntime(config: LoadedConfig, experimentDir: string, pluginPatchPath?: string, onWarning?: (message: string) => void, configTransport?: ConfigTransportLookup, network = new NetworkRuntime(config.network)) {
  assertServiceBindings(config);
  const selected = runtimeSelection(config.experiment);
  const configDirectory = resolve(experimentDir);
  const services = Object.fromEntries(
    Object.entries(config.auths).map(([name, auth]) => {
      const model = config.experiment.services[name];
      if (!model) throw new TypeError(`missing model for service ${name}`);
      return [name, { model, auth }];
    }),
  );
  const model = selected?.service ? config.experiment.services[selected.service] : undefined;
  const offline: PluginFactoryContext["nativeSolver"] = model?.nativeAuth ? {
    model, native: { source: model.nativeAuth.source ?? "auto", async acquire() {
      throw new Error("Offline configuration cannot grant native credentials");
    } },
  } : undefined;
  return {
    ...(offline ? { nativeSolver: offline } : {}),
    network,
    benchmarkName: config.benchmarkName ?? config.experiment.benchmark.name,
    ...(selected ? { componentName: selected.name } : {}),
    hardware: config.experiment.hardware ?? "npu",
    ...(config.experiment.protocolOptions && { protocolOptions: structuredClone(config.experiment.protocolOptions) }),
    imageConfigFingerprint: fingerprintImageConfig(config.experiment as unknown as import("../../core/contracts/task.js").JsonValue, configTransport),
    services,
    ...(selected?.service === undefined ? {} : { serviceName: selected.service }),
    environmentName: config.experiment.environment.name,
    configDirectory,
    ...(pluginPatchPath === undefined ? {} : { pluginPatchPath }),
    ...(onWarning === undefined ? {} : { onWarning }),
    resolvePath: (path: string) => resolve(configDirectory, path),
  };
}

async function instantiateBenchmark(
  registry: PluginRegistry, config: LoadedConfig, runtime: PluginFactoryContext,
  includeExecutor: boolean,
  createDomain = registry.ctx.evaluator.prepareDomain(config.experiment),
  createBenchmark = registry.ctx.evaluator.prepare("benchmark", config.experiment.benchmark),
) {
  const evaluator = registry.ctx.evaluator;
  const input = config.experiment;
  const registration = evaluator.protocol(input.protocol);
  const domain = await createDomain(runtime, includeExecutor);
  // The executor can hold a live login binding. Only the execution protocol needs it.
  const components = new Map(domain);
  if (input.runtimeSlot !== undefined) components.delete(input.runtimeSlot);
  const { nativeSolver: _nativeSolver, ...benchmarkRuntime } = runtime;
  const benchmark = await createBenchmark({ ...benchmarkRuntime, components });
  benchmark.validateRun?.(structuredClone(input));
  const protocol = registration.execution.create(structuredClone(input), benchmark);
  if (protocol.codec !== registration.results.codec) throw new TypeError("Execution and offline reporting must share the registered codec");
  const protocolIdentity = bindProtocol(protocol, benchmark, input);
  if (protocol.resources?.length && (config.deployment || evaluator.executionLocation(input.scheduler.name) === "remote"))
    throw new TypeError("This scheduler cannot retain shared resources between attempts");
  const selected = input.runtimeSlot && includeExecutor ? domain.get(input.runtimeSlot)?.value : undefined;
  if (selected !== undefined && !isRuntime(selected)) throw new TypeError("Runtime component requires requirements()");
  return { benchmark, protocol, protocolIdentity, domain, ...(selected && { executor: selected }) };
}

function isRuntime(value: unknown): value is import("../../core/contracts/component.js").RuntimeComponent {
  return !!value && typeof value === "object" && "requirements" in value && typeof value.requirements === "function";
}

/** Resources created here belong to the caller's registry, including on failure. */
export async function createRunComponents(
  registry: PluginRegistry,
  config: LoadedConfig,
  experimentDir: string,
  onWarning?: (message: string) => void,
  imageConfigFingerprint?: string,
  options: RunComponentOptions = {},
): Promise<RunComponents> {
  const plugins = options.plugins ?? [];
  await registry.loadPlugins(plugins.map(plugin => plugin.id));
  const createDecorators = registry.prepareStoreDecorators(plugins);
  const reportingSelections = [
    { role: "protocol" as const, name: config.experiment.protocol },
    { role: "benchmark" as const, name: config.experiment.benchmark.name },
    ...config.experiment.metrics.map(selection => ({ role: "metrics" as const, name: selection.name })),
    { role: "reporter" as const, name: config.experiment.reporter.name },
  ];
  const { ctx, patch, entries, pluginVersions } = registry;
  const reportingProviders = Object.fromEntries(reportingSelections.flatMap(selection => {
    const key = `${selection.role}:${selection.name}`;
    const provider = registry.reportingProviders[key];
    return provider === undefined ? [] : [[key, provider]];
  }));
  // Resolve names and validate every private config before any factory can
  // allocate a workspace, start a process, or perform model I/O.
  const createDomain = ctx.evaluator.prepareDomain(config.experiment, options.nativeSolver);
  const createSource = ctx.evaluator.prepare("benchmark", config.experiment.benchmark);
  const createEnvironment = ctx.evaluator.prepare("environment", config.experiment.environment);
  const createMetrics = config.experiment.metrics.map(selection => ctx.evaluator.prepare("metrics", selection));
  const createReporter = ctx.evaluator.prepare("reporter", config.experiment.reporter);
  const createStore = ctx.evaluator.prepare("store", config.experiment.store);
  const createScheduler = ctx.evaluator.prepare("scheduler", config.experiment.scheduler);

  const runtime = { ...createPluginRuntime(config, experimentDir, patch.patchPath ?? undefined, onWarning, (role, name) => ctx.evaluator.configTransport(role, name)),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(imageConfigFingerprint ? { imageConfigFingerprint } : {}) };
  registry.ctx.effect(() => () => runtime.network.dispose(), "Network client lifecycle");
  let binding = options.solverRuntimeBinding;
  const solver = runtimeSelection(config.experiment);
  if (options.prepareRuntime && !binding && solver) {
    const { environment, scheduler } = config.experiment;
    const prepared = await prepareRaySolverRuntime(solver, environment.name, experimentDir,
      (_role, name) => ctx.evaluator.configTransport("component/" + config.experiment.protocol + "/" + config.experiment.runtimeSlot, name), options.signal ?? new AbortController().signal,
      options.resumeDirectory, runtime.network, scheduler.name !== "ray");
    if (prepared) {
      registry.ctx.effect(() => prepared.dispose, "Frozen solver runtime");
      binding = prepared.binding;
    }
  }
  const bound = binding ? { ...runtime, solverRuntimeBinding: binding } : runtime;
  const assembled = await instantiateBenchmark(registry, config, bound, true, createDomain, createSource);
  const { protocolIdentity } = assembled;
  if (Object.values(config.auths).some(({ value }) => value && Object.values(protocolIdentity).some(field =>
      typeof field === "string" && (field === value || value.length >= 8 && field.includes(value)))))
    throw new TypeError("Credential in protocol identity");
  const environment = await createEnvironment(bound);
  const reportingRuntime = { configDirectory: runtime.configDirectory, resolvePath: runtime.resolvePath };
  const metrics: Metrics[] = [];
  for (const createMetric of createMetrics) metrics.push(await createMetric(reportingRuntime));
  const reporter = await createReporter(reportingRuntime);
  const provider = ctx.evaluator.protocol(config.experiment.protocol).reporting;
  const content = ctx.evaluator.benchmarkReport(config.experiment.benchmark.name);
  reporter.configure?.([...(provider ? [provider] : []), ...(content ? [content] : []), ...metrics.flatMap(m => m.reporting ?? [])]);
  let store = await createStore({ ...runtime, resultCodec: assembled.protocol.codec });
  for (const createDecorator of createDecorators) store = await (await createDecorator(runtime))(store);
  const scheduler = await createScheduler(bound);
  if (assembled.protocol.resources?.length && scheduler.executionLocation === "remote")
    throw new TypeError("This scheduler cannot retain shared resources between attempts");

  return {
    ...assembled,
    ...(config.resolution && { referenceOrigins: Object.freeze({ ...config.resolution.origins }) }),
    ...(binding ? {
      runtimeReference: { digest: binding.digest, entry: binding.entry },
      async retainRuntime(directory: string, signal: AbortSignal) {
        await retainRunSolverRuntime(directory, { ...binding, dispose: async () => undefined }, signal);
      },
    } : {}),
    environment,
    metrics,
    reporter,
    store,
    scheduler,
    pluginVersions,
    pluginRuntime: {
      configDirectory: runtime.configDirectory,
      ...(patch.patchPath === null ? {} : { patchPath: patch.patchPath }),
      entries: structuredClone(entries),
      reportingProviders,
      ...(plugins.length === 0 ? {} : { plugins: structuredClone(plugins) }),
    },
  };
}

/** Create only the benchmark; the caller keeps ownership of the registry. */
export async function createBenchmark(
  registry: PluginRegistry,
  config: LoadedConfig,
  experimentDir: string,
): Promise<UnitSource> {
  const runtime = createPluginRuntime(config, experimentDir, registry.patch.patchPath ?? undefined);
  registry.ctx.effect(() => () => runtime.network.dispose(), "Network client lifecycle");
  return (await instantiateBenchmark(registry, config, runtime, false)).benchmark;
}
