import { basename, join, resolve } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";
import { assertBinaryPlatform, binaryPlatform, prebuiltFiles, runtimeCommand, runtimeSourceFiles } from "../shared/runtime-source.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { parsePortable, pythonEntry, pythonProbe, type PortableProject } from "../shared/portable-spec.js";
import {
  EVALUATOR_PYTHON_EXECUTABLE, PINNED_PYTHON_IMAGE,
} from "../../infrastructure/containers/runtime-contract.js";

type Entry = { executable: string; args: string[] };
export type CustomRuntime = PortableProject;

export function literalArgs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && !/[\0\r\n]|\{root\}/u.test(item)))
    throw new TypeError("Expected literal arguments without control characters or root substitutions");
  return [...value];
}

const interpreters = new Set(["python", "python3", "node"]);
export function parseCustomRuntime(value: unknown): CustomRuntime {
  const runtime = expectRecord(value, "custom.runtime");
  rejectUnknown(runtime, ["path", "entry", "build", "portable"], "custom.runtime");
  const path = expectNonEmptyString(runtime.path, "custom.runtime.path");
  const entry = runtime.entry === undefined ? undefined : runtimeCommand(runtime.entry, "runtime.entry", true);
  const steps = runtime.build === undefined ? [] : runtime.build;
  if (!Array.isArray(steps) || (steps.length && !entry))
    throw new TypeError("runtime.build requires a project entry and an array of commands");
  const build = steps.map((step) => runtimeCommand(step, "runtime.build"));
  const portable = runtime.portable === undefined ? undefined : parsePortable(runtime.portable, entry, build);
  return { path, ...(entry ? { entry } : {}), build, ...(portable ? { portable } : {}) };
}

export async function customInput(
  runtime: CustomRuntime,
  directory: string,
  signal: AbortSignal,
  frozen?: string,
): Promise<SolverRuntimeInput> {
  signal.throwIfAborted();
  const root = frozen ?? (await realpath(resolve(directory, runtime.path)));
  const info = await lstat(root);
  if (!runtime.entry) {
    if (!info.isFile()) throw new TypeError("custom.runtime.path requires a file or a directory with runtime.entry");
    const entry = "runtime/" + runtimeRelativePath(basename(root));
    return { entry, files: [{ source: root, target: entry, executable: true }] };
  }
  if (!info.isDirectory()) throw new TypeError("runtime.entry requires a project directory");
  const files = runtime.portable && !runtime.build.length && !frozen
    ? await prebuiltFiles(root, runtime.portable.files, signal)
    : await runtimeSourceFiles(root, "runtime", signal, frozen ? "snapshot" : "checkout");
  const { executable, args } = runtime.entry;
  const script = interpreters.has(executable);
  const entry = files.find((file) => file.target === "runtime/" + (script ? args[0] : executable));
  if (!entry && !runtime.build.length) throw new TypeError("Missing custom entry in project snapshot");
  if (entry && !script) entry.executable = true;
  if (!files.length) throw new TypeError("Empty custom project");
  return { entry: "runtime", files };
}

export async function installationFor(
  runtime: CustomRuntime,
  input: SolverRuntimeInput,
  environment: string,
): Promise<RuntimeInstallation> {
  const files = input.files.map((file) => ({ ...file, target: file.target.slice("runtime/".length) }));
  const entry = runtime.entry?.executable ?? files[0]!.target;
  if ((!runtime.build.length || runtime.portable) && !(runtime.entry && interpreters.has(entry))) {
    const platform = await binaryPlatform(files.find((file) => file.target === entry)!.source);
    if (runtime.portable && !platform) throw new TypeError("Expected a native portable executable or an explicit Node or Python entry");
    if (platform) assertBinaryPlatform("custom", platform, environment, runtime.portable ? "linux/amd64" : undefined);
    if (runtime.portable) {
      const file = files.find(candidate => candidate.target === entry);
      if (file) Object.assign(file, { executable: true });
    }
  }
  const python = runtime.portable && pythonEntry(runtime.entry);
  return {
    id: python ? "custom:" + PINNED_PYTHON_IMAGE : "custom", cacheName: "custom", files,
    ...(python ? { dockerPython: true } : {}),
    probes: python ? [pythonProbe()] : [],
    commands: runtime.portable ? [] : runtime.build,
    ...(runtime.portable ? { dockerPlatform: "linux/amd64" as const } : {}),
  };
}

export function launch(runtime: CustomRuntime, root: string, path: typeof join, file: string): Entry {
  const entry = runtime.entry;
  if (!entry) return { executable: path(root, file), args: [] };
  if (!interpreters.has(entry.executable)) return { executable: path(root, entry.executable), args: entry.args };
  if (runtime.portable && pythonEntry(entry))
    return { executable: EVALUATOR_PYTHON_EXECUTABLE, args: ["-E", "-s", "-S", "-B", path(root, entry.args[0]!), ...entry.args.slice(1)] };
  return { executable: entry.executable, args: [path(root, entry.args[0]!), ...entry.args.slice(1)] };
}
