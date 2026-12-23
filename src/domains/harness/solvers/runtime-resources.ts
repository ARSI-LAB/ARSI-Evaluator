import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SolverRuntimeBinding, SolverRuntimeInput } from "../../../core/contracts/config-transport.js";
import type { InspectResources } from "../../../runtimes/shared/resource-tree.mjs";
import { isSensitiveRuntimeFile } from "../../../runtimes/shared/runtime-source.js";
import { safePart, saveFile } from "./resource-files.js";

type PrepareRuntime = (resources: string | undefined) => Promise<SolverRuntimeInput | undefined>;
type StageFile = (file: Parameters<typeof saveFile>[1]) => Promise<void>;

// Keep resources outside the engine subtree so they cannot affect its build inventory.
export async function stageRuntimeResources(
  input: SolverRuntimeInput | undefined | PrepareRuntime,
  collect: (add: StageFile) => Promise<void>,
  signal: AbortSignal,
): Promise<SolverRuntimeInput> {
  let engine = typeof input === "function" ? undefined : input;
  let stage: string | undefined;
  const dispose = async () => {
    try {
      await engine?.dispose?.();
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
    }
  };
  try {
    signal.throwIfAborted();
    const root = stage = await mkdtemp(join(tmpdir(), "solver-resources-"));
    const resources: SolverRuntimeInput["files"] = [];
    await collect(async (file) => {
      signal.throwIfAborted();
      if (isSensitiveRuntimeFile(file.path)) throw new TypeError("Sensitive solver resource " + file.path);
      for (const part of file.path.split("/")) {
        if (isSensitiveRuntimeFile(safePart(part))) throw new TypeError("Sensitive solver resource " + part);
      }
      const source = await saveFile(root, file, signal);
      resources.push({ source, target: "runtime/resources/" + file.path, executable: file.executable });
    });
    if (resources.length === 0) throw new TypeError("Cannot archive an empty solver resource directory");
    // Resolve release constraints from the exact bytes being archived.
    if (typeof input === "function") engine = await input(root);
    const files = (engine?.files ?? []).map((file) => ({ ...file, target: "runtime/engine/" + file.target }));
    return {
      entry: engine ? "runtime/engine/" + engine.entry : "runtime/resources",
      files: files.concat(resources),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function withNativeResources(
  inspect: InspectResources, path: string | undefined, directory: string, signal: AbortSignal, prepare: PrepareRuntime,
): Promise<SolverRuntimeInput | undefined> {
  if (!path) return prepare(undefined);
  return stageRuntimeResources(prepare, async (add) => {
    await inspect(resolve(directory, path), undefined,
      (path, data, executable) => add({ path, data, executable }));
  }, signal);
}

export function boundEnginePath(binding: SolverRuntimeBinding | undefined) {
  return binding?.entry === "runtime/resources" ? undefined : binding?.path;
}

export function boundResourcePath(binding: SolverRuntimeBinding | undefined, path: string, directory: string) {
  if (!binding) return resolve(directory, path);
  if (binding.entry === "runtime/resources") return binding.path;
  if (!binding.entry.startsWith("runtime/engine/")) throw new Error("Missing frozen solver resources");
  const root = binding.entry.split("/").slice(1).reduce((parent) => dirname(parent), binding.path);
  return join(root, "resources");
}
