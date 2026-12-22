import { loadNetworkConfig } from "../config/network.js";
import { NetworkRuntime } from "../infrastructure/network/runtime.js";
import { join } from "node:path";
import type { NetworkAccess } from "../core/contracts/network.js";
import { latestNpm } from "../runtimes/shared/latest.js";
import { discoverNativeSolver, isNativeSolver, nativeAdapter } from "../runtimes/shared/native-solver-source.js";
import { deepagentsSource } from "../runtimes/deepagents/source.js";
import { dshSource } from "../runtimes/dsh/source.js";
import { hermesSource } from "../runtimes/hermes/source.js";
import { jiuwenswarmSource } from "../runtimes/jiuwenswarm/source.js";
import { identify, piSdkPackage } from "../runtimes/pi/sdk-source.js";

const projects = [deepagentsSource, dshSource, hermesSource, jiuwenswarmSource];

/** Resolve a moving selection for a multi-run caller before it locks its experiment. */
export async function resolveSolverRuntime(
  name: string,
  selection: "latest" | "local",
  options: { signal?: AbortSignal; environment?: string; networkConfigPath?: string } = {},
): Promise<{ version: string } | { path: string }> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const network =
    selection === "latest" ? new NetworkRuntime(await loadNetworkConfig(options.networkConfigPath)) : undefined;
  try {
    return await resolveRuntimeSelection(name, selection, options.environment ?? "local", signal, network);
  } finally {
    await network?.dispose();
  }
}

async function resolveRuntimeSelection(
  name: string,
  selection: "latest" | "local",
  environment: string,
  signal: AbortSignal,
  network?: NetworkAccess,
) {
  if (name === "custom") throw new TypeError("custom requires runtime.path");
  const project = projects.find(adapter => adapter.name === name);
  if (project) {
    if (selection === "latest") return { version: await project.latest(signal, network) };
    const runtime = await project.discover({ source: "local" }, process.cwd(), process.env);
    return { path: runtime.workspace ?? runtime.path };
  }
  if (selection === "local") {
    const local = { source: "local" } as const;
    if (isNativeSolver(name)) {
      const found = await discoverNativeSolver(name, local, process.cwd(), process.env, environment);
      if (found.kind === "package-archive") return { path: found.file };
      if (found.kind === "custom" && found.singleFile) return { path: join(found.root, found.entry) };
      if (found.kind === "binary") {
        if (found.resources?.length)
          throw new TypeError("Use runtime.path with the full CLI directory including companion files");
        return { path: join(found.root, found.entry) };
      }
      return { path: found.root };
    }
    if (name === "pi" || name === "simpleagent") {
      const sdk = await identify(local, process.cwd(), process.env);
      if (!sdk.root) throw new TypeError("Unable to resolve local Pi SDK");
      return { path: sdk.root };
    }
    throw new TypeError(name + " does not provide a local runtime");
  }
  const adapter = nativeAdapter(name);
  if (adapter?.latest) return { version: (await adapter.latest(signal, network)).version };
  const npm = name === "pi" || name === "simpleagent" ? piSdkPackage : adapter?.npm;
  if (!npm) throw new TypeError(name + " has no managed latest release available");
  return { version: await latestNpm(npm, signal, network) };
}

/** Resolve a file selected by the user before capturing it outside the installation.
 * A package entry needs its siblings. A standalone program never owns its parent. */
export async function resolveSolverRuntimeFile(name: string, path: string, environment = "local") {
  if (name === "pi" || name === "simpleagent") {
    const sdk = await identify({ path }, process.cwd(), process.env);
    if (!sdk.root) throw new TypeError("Missing Pi SDK package");
    return { kind: "package" as const, path: sdk.root };
  }
  if (name === "dsh") {
    const project = await dshSource.discover({ path }, process.cwd(), process.env);
    return { kind: project.kind, path: project.workspace ?? project.path };
  }
  if (isNativeSolver(name)) {
    const found = await discoverNativeSolver(name, { path }, process.cwd(), process.env, environment);
    if (found.kind === "package") return { kind: found.kind, path: found.root };
    if (found.kind === "binary" && found.resources?.length)
      throw new TypeError("Use runtime.path with the full CLI directory including companion files");
  }
  return { kind: "file" as const, path };
}
