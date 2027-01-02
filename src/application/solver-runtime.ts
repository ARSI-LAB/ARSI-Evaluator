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
