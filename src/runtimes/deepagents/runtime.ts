import { pythonRelayFiles, searchToolFiles } from "../shared/task-resource-files.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeVersion, resolveLinuxUvBinary } from "../../infrastructure/runtime-installation/uv-binary.js";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import { stagingFiles, stagingProbe, hashRuntimeSource, candidateBuildFiles } from "../shared/runtime-files.js";
import { inspect } from "./assets/resources.mjs";

export async function deepagentsEnvironmentInstallation(path: string, environment: string | undefined, signal: AbortSignal): Promise<RuntimeInstallation> {
  return environment === "docker" ? deepagentsDockerRuntimeInstallation(path, signal) : deepagentsRuntimeInstallation(signal);
}

export async function deepagentsPythonProvenance(environment: string | undefined, signal: AbortSignal): Promise<string> {
  if (environment === "docker") return "docker uv-managed cpython 3.12 (provisioned in the solver image)";
  const python = await resolveDeepagentsPythonRuntime(signal);
  return `${python.source} ${python.version}`;
}

/** Pinned deepagents release; fresh installs are constrained to it via assets/constraints.txt. */
export const DEEPAGENTS_VERSION = "0.7.15";
export const deepagentsRunner = fileURLToPath(new URL("./assets/runner.py", import.meta.url));
export const deepagentsConstraints = fileURLToPath(new URL("./assets/constraints.txt", import.meta.url));
export type DeepagentsSelection = {
  version: string;
  constraints: string;
  files: RuntimeInstallation["files"];
  target?: string;
  locked?: boolean;
  buildWithResources?: boolean;
};

/** In-image asset layout for the docker solver image (see design/20260929-01). */
export const DEEPAGENTS_DOCKER_RESOURCES_TARGET = "resources";
export const DEEPAGENTS_DOCKER_HOME_TARGET = "deepagents/home";
export const DEEPAGENTS_DOCKER_UV_TARGET = "uv-bin/uv";

export class DeepagentsRuntimeError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "DeepagentsRuntimeError";
  }
}

export type DeepagentsPythonRuntime =
  | { source: "uv"; command: string; version: string }
  | { source: "python"; command: string; version: string };

/**
 * Resolve the python runtime the DeepAgents installer will use for venv creation,
 * in the same order as the upstream installer: UV_BIN > PATH uv, then
 * PYTHON_BIN > PATH python3.13/3.12/3.11/3 with the >= 3.11 gate.
 */
export async function resolveDeepagentsPythonRuntime(signal: AbortSignal): Promise<DeepagentsPythonRuntime> {
  signal.throwIfAborted();
  if (process.platform === "win32") {
    throw new DeepagentsRuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "deepagents requires a POSIX venv layout; Windows hosts are not supported in this release",
    );
  }
  const uv = await probeVersion(process.env.UV_BIN ?? "uv", ["--version"], signal);
  if (uv !== null) {
    const version = /^uv\s+(\S+)/u.exec(uv)?.[1];
    if (version !== undefined) return { source: "uv", command: process.env.UV_BIN ?? "uv", version };
  }
  const candidates = [process.env.PYTHON_BIN, "python3.13", "python3.12", "python3.11", "python3", "python"].filter(
    (value): value is string => value !== undefined && value !== "",
  );
  for (const candidate of [...new Set(candidates)]) {
    const version = await probeVersion(
      candidate,
      ["-c", "import sys; print('%d.%d.%d' % sys.version_info[:3])"],
      signal,
    );
    if (version === null) continue;
    const [major, minor] = version.split(".").map(part => Number.parseInt(part, 10));
    if ((major ?? 0) === 3 && (minor ?? 0) >= 11) return { source: "python", command: candidate, version };
  }
  throw new DeepagentsRuntimeError(
    "ENV_RUNTIME_INSTALL_FAILED",
    "deepagents requires uv on PATH (preferred) or python >= 3.11; neither was found",
  );
}

export async function deepagentsRuntimeInstallation(signal: AbortSignal, selection?: DeepagentsSelection): Promise<RuntimeInstallation> {
  signal.throwIfAborted();
  const expected = selection?.version ?? DEEPAGENTS_VERSION;
  const constraintFile = selection?.constraints ?? deepagentsConstraints;
  const [runner, constraints, python, stagingAssets] = await Promise.all([
    readFile(deepagentsRunner, { signal }),
    readFile(constraintFile, { encoding: "utf8", signal }),
    resolveDeepagentsPythonRuntime(signal),
    stagingFiles(new URL("./assets/install.mjs", import.meta.url)),
  ]);
  const pin = constraints.trim();
  if (pin !== `deepagents==${expected}`) {
    throw new DeepagentsRuntimeError("ENV_RUNTIME_INSTALL_FAILED", `constraints.txt must pin deepagents==${expected}`);
  }
  const files = [
    ...stagingAssets,
    ...searchToolFiles(),
    ...pythonRelayFiles("deepagents"),
    { source: deepagentsRunner, target: "deepagents/runner.py" },
    { source: constraintFile, target: "deepagents/constraints.txt" },
    ...(selection?.files ?? []),
  ];
  const pythonProbe =
    python.source === "uv"
      ? { executable: python.command, args: ["--version"] }
      : {
          executable: python.command,
          args: ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)"],
        };
  const commands: RuntimeInstallation["commands"] = [];
  const probes = [stagingProbe("deepagents/assets/install.mjs"), pythonProbe];
  // The installation id covers the exact assets, the resolved python runtime
  // and the probes, so a changed interpreter or runner forces a new resources
  // home identity instead of reusing an incompatible installation.
  const hash = createHash("sha256")
    .update("deepagents-runtime-1")
    .update(runner)
    .update(constraints)
    .update(python.command)
    .update(python.version);
  for (const file of files) {
    hash.update(file.target);
    await hashRuntimeSource(hash, file.source, signal);
  }
  hash.update(canonicalJson({ commands, probes }));
  return { id: `deepagents:${hash.digest("hex")}`, cacheName: selection ? "deepagents" : `deepagents-${expected}`, files, commands, probes };
}

// The packaged graph imports its extensions at run time. A custom Python
// project may consume arbitrary files during its editable install.
const defaultGraph = fileURLToPath(new URL("./assets/default/", import.meta.url));
const graphInputs = ["pyproject.toml", "langgraph.json", "agent.py"];
async function usesDefaultGraph(resources: string, signal: AbortSignal) {
  const extensions = ["skills", "tools", "middleware", "subagents", "prompts", "memory", "plugins", "AGENTS.md"];
  const names = await readdir(resources);
  if (!names.every(name => graphInputs.includes(name) || extensions.includes(name))) return false;
  for (const name of graphInputs) {
    if (!names.includes(name)) return false;
    const bytes = await readFile(join(resources, name), { signal });
    if (!bytes.equals(await readFile(join(defaultGraph, name), { signal }))) return false;
  }
  return true;
}

export async function deepagentsDockerRuntimeInstallation(
  resourcesDir: string,
  signal: AbortSignal,
  selection?: DeepagentsSelection,
): Promise<RuntimeInstallation> {
  signal.throwIfAborted();
  const expected = selection?.version ?? DEEPAGENTS_VERSION;
  const constraintFile = selection?.constraints ?? deepagentsConstraints;
  const [runner, constraints, uv, stagingAssets] = await Promise.all([
    readFile(deepagentsRunner, { signal }),
    readFile(constraintFile, { encoding: "utf8", signal }),
    resolveLinuxUvBinary(signal, message => new DeepagentsRuntimeError("ENV_RUNTIME_INSTALL_FAILED", message)),
    stagingFiles(new URL("./assets/install.mjs", import.meta.url)),
  ]);
  const pin = constraints.trim();
  if (pin !== `deepagents==${expected}`) {
    throw new DeepagentsRuntimeError("ENV_RUNTIME_INSTALL_FAILED", `constraints.txt must pin deepagents==${expected}`);
  }
  const home = `{root}/${DEEPAGENTS_DOCKER_HOME_TARGET}`;
  const resources = `{root}/${DEEPAGENTS_DOCKER_RESOURCES_TARGET}`;
  const project = "{root}/deepagents/project";
  const builtIn = !selection?.buildWithResources && await usesDefaultGraph(resourcesDir, signal);
  const uvBin = `{root}/${DEEPAGENTS_DOCKER_UV_TARGET}`;
  const uvPythonDir = "{root}/uv-python";
  const uvCacheDir = "{root}/.uv-cache";
  const uvEnv = {
    UV_PYTHON_INSTALL_DIR: uvPythonDir,
    UV_CACHE_DIR: uvCacheDir,
    // Large wheels can exceed uv's default timeout even with a build proxy.
    UV_HTTP_TIMEOUT: "300",
  };
  const files = [
    ...stagingAssets,
    ...searchToolFiles(),
    ...pythonRelayFiles("deepagents"),
    { source: deepagentsRunner, target: "deepagents/runner.py" },
    { source: constraintFile, target: "deepagents/constraints.txt" },
    ...(selection?.files ?? []),
    { source: uv.path, target: DEEPAGENTS_DOCKER_UV_TARGET },
    ...(builtIn
      ? graphInputs.map(name => ({ source: join(defaultGraph, name), target: "deepagents/project/" + name }))
      : await candidateBuildFiles(resourcesDir, DEEPAGENTS_DOCKER_RESOURCES_TARGET, inspect, signal)),
  ];
  const commands: RuntimeInstallation["commands"] = [
    { executable: uvBin, args: ["venv", "--python", "3.12", home], cwd: ".", env: uvEnv },
    // An editable install can generate egg-info next to pyproject.toml.
    // Keep its private project for the venv lifetime and verify the original.
    ...(builtIn ? [] : [{ executable: "cp", args: ["-R", "--", resources, project] }]),
    ...(selection?.locked ? [{
      executable: uvBin, args: ["pip", "install", "--python", home + "/bin/python", "--require-hashes",
        "--no-deps", "--only-binary", ":all:", "-r", "{root}/deepagents/requirements.txt"], env: uvEnv,
    }] : []),
    {
      executable: uvBin,
      args: ["pip", "install", "--python", home + "/bin/python", ...(selection?.locked ? ["--no-deps"] : []), "-e", project,
        ...(selection?.target === undefined ? [] : [`{root}/${selection.target}`])],
      cwd: ".",
      env: { ...uvEnv, UV_CONSTRAINT: "{root}/deepagents/constraints.txt" },
    },
    { executable: uvBin, args: ["cache", "clean"], cwd: ".", env: { UV_CACHE_DIR: uvCacheDir } },
  ];
  const probes: RuntimeInstallation["probes"] = [
    stagingProbe("deepagents/assets/install.mjs"),
    {
      executable: `${home}/bin/python`,
      args: ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)"],
    },
    {
      executable: `${home}/bin/python`,
      args: [
        "-c",
        `from importlib.metadata import version; raise SystemExit(0 if version("deepagents") == ${JSON.stringify(expected)} else 1)`,
      ],
    },
  ];
  const hash = createHash("sha256")
    .update("deepagents-docker-runtime-1")
    .update(runner)
    .update(constraints)
    .update(uv.version);
  for (const file of files) {
    hash.update(file.target);
    await hashRuntimeSource(hash, file.source, signal);
  }
  hash.update(canonicalJson({ commands, probes }));
  return { id: `deepagents-docker:${hash.digest("hex")}`, cacheName: selection ? "deepagents" : `deepagents-${expected}`, files, commands, probes,
    ...(selection ? { dockerPlatform: "linux/amd64" } : {}) };
}
