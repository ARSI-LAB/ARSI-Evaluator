import { lstat } from "node:fs/promises";
import { runtimeEnvironment } from "../config/resolve.js";
import { loadNetworkConfig } from "../config/network.js";
import { NetworkRuntime } from "../infrastructure/network/runtime.js";
import type {
  HarnessRuntimeExportRequest, HarnessRuntimeLockRequest, HarnessRuntimeOperations, HarnessRuntimeRequest, RuntimeTarget,
} from "../core/contracts/solver-runtime.js";
import { openBuiltinRegistry } from "./plugins/open-registry.js";

async function withRuntime<R extends HarnessRuntimeRequest, T>(
  request: R, action: (runtime: HarnessRuntimeOperations, target: RuntimeTarget<R>) => Promise<T>,
) {
  request.signal.throwIfAborted();
  const registry = await openBuiltinRegistry();
  try {
    const runtime = registry.ctx.evaluator.componentRuntime("harness", request.solver.name);
    const defaults = request.environment === undefined && request.benchmark
      ? runtimeEnvironment(request.benchmark, request.solver.name, registry.ctx.evaluator.configCatalog())
      : { environment: "local" };
    const result = await action(runtime, { ...defaults, ...request });
    request.signal.throwIfAborted();
    return result;
  } finally {
    await registry.dispose();
  }
}

/** Offline. Use resolveRuntimeProject for an explicit Git checkout before inspection. */
export function inspectHarnessRuntime(request: HarnessRuntimeRequest) {
  return withRuntime(request, (runtime, target) => runtime.inspect(target));
}

/** A first lock may resolve a moving release or its exact distribution metadata. */
export async function lockHarnessRuntime(request: HarnessRuntimeLockRequest) {
  let network: NetworkRuntime | undefined;
  try {
    return await withRuntime(request, (runtime, target) => runtime.lock(target, async () =>
      network ??= new NetworkRuntime(await loadNetworkConfig(request.networkConfigPath))));
  } finally {
    await network?.dispose();
  }
}

export function exportHarnessRuntime(request: HarnessRuntimeExportRequest) {
  return withRuntime(request, (runtime, target) => runtime.export(target));
}

/** Compatibility for SDK clients which only need a version or local path. */
export async function resolveSolverRuntime(
  name: string,
  selection: "latest" | "local",
  options: { signal?: AbortSignal; environment?: string; networkConfigPath?: string } = {},
): Promise<{ version: string } | { path: string }> {
  const directory = process.cwd();
  const request = {
    ...options, directory, signal: options.signal ?? new AbortController().signal, environment: options.environment ?? "local",
    solver: { name, config: { runtime: selection === "local" ? { source: "local" } : { version: "latest" } } },
  };
  if (selection === "local") {
    const { config } = await inspectHarnessRuntime(request);
    if (typeof config.path === "string") return { path: config.path };
    throw new TypeError(name + " does not provide a local runtime");
  }
  const { config } = await lockHarnessRuntime({ ...request, destination: directory });
  if (typeof config.version !== "string") throw new TypeError(name + " has no managed latest release available");
  return { version: config.version };
}

export async function resolveSolverRuntimeFile(name: string, path: string, environment = "local") {
  const { config, inspection } = await inspectHarnessRuntime({
    solver: { name, config: { runtime: { path } } }, directory: process.cwd(), environment, signal: new AbortController().signal,
  });
  if (typeof config.path === "string" && (await lstat(config.path)).isDirectory())
    return { kind: inspection.kind === "checkout" ? "checkout" as const : "package" as const, path: config.path };
  return { kind: "file" as const, path };
}
