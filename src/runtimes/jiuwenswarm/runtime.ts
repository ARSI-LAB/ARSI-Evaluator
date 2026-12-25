import { gte } from "semver";
import { pythonRelayFiles, searchToolFiles } from "../shared/task-resource-files.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { createHash } from "node:crypto";
import { access, constants, readFile, readdir, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import { stagingFiles, stagingProbe, hashRuntimeSource } from "../shared/runtime-files.js";
import { resolveLinuxUvBinary } from "../../infrastructure/runtime-installation/uv-binary.js";
import { exactNpmVersion, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";

export const JIUWENSWARM_MIN_VERSION = "0.2.11";
export function validateJiuwenswarmRelease(version: string) {
  if (!gte(version, JIUWENSWARM_MIN_VERSION))
    throw unavailable("jiuwenswarm", "no verified release before workswarm " + JIUWENSWARM_MIN_VERSION + "; use runtime.path for older checkouts");
}

export const JIUWENSWARM_LOCAL_SOURCE_TARGET = "jiuwenswarm-candidate";

export function jiuwenswarmCheckoutFiles(checkout: string, target: string, signal: AbortSignal) {
  return runtimeSourceFiles(checkout, target, signal, "checkout", ["sessions", "logs"]);
}

/** Use the release segment for version compatibility and the normalized PEP 440 version for installed metadata. */
export function jiuwenswarmCheckoutVersion(version: string) {
  const match = /^(\d+\.\d+\.\d+)(?:[._-]?(alpha|beta|preview|pre|rc|a|b|c)[._-]?(\d*))?$/iu.exec(version);
  if (!match?.[1]) throw unavailable("jiuwenswarm", `unsupported Python checkout version ${JSON.stringify(version)}`);
  const compatibility = exactNpmVersion(match[1], "jiuwenswarm");
  const label = match[2]?.toLowerCase();
  const stage = label === undefined ? "" : label.startsWith("a") ? "a" : label.startsWith("b") ? "b" : "rc";
  const distribution = stage ? compatibility + stage + (match[3] ?? "").replace(/^0+(?=\d)/u, "").padStart(1, "0") : compatibility;
  return { compatibility, distribution };
}

export const jiuwenswarmMultimodalRunner = fileURLToPath(new URL("./assets/multimodal-runner.py", import.meta.url));
const jiuwenswarmToolPolicy = {
  source: fileURLToPath(new URL("./assets/tool_policy.py", import.meta.url)), target: "jiuwenswarm/tool_policy.py",
};

/** Use the installed entry point's environment, never an unrelated system Python. */
export async function resolveJiuwenswarmPython(command: string): Promise<string> {
  const python = join(dirname(await realpath(command)), process.platform === "win32" ? "python.exe" : "python");
  if (!(await isExecutable(python)))
    throw new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", "JiuwenSwarm requires the Python interpreter beside its process CLI entry point");
  return python;
}
/** Default headless task deadline; solver.config.jiuwenswarmTimeoutSeconds can override it. */
export const JIUWENSWARM_TIMEOUT_SECONDS = 600;

/** In-image asset layout for the docker solver image. */
export const JIUWENSWARM_DOCKER_RESOURCES_TARGET = "resources";
export const JIUWENSWARM_DOCKER_HOME_TARGET = "jiuwenswarm/home";
export const JIUWENSWARM_DOCKER_SOURCE_TARGET = "jiuwenswarm-src";
export const JIUWENSWARM_DOCKER_UV_TARGET = "uv-bin/uv";

/**
 * Checkout entries the docker install copies into the solver image. The app
 * source and the packaging metadata are the whole build input; the repository's
 * tests, docs, deploy scripts, lockfiles and `packages/` sub-projects are not
 * part of the installed distribution.
 */
const JIUWENSWARM_DOCKER_SOURCE_ENTRIES: readonly string[] = [
  "pyproject.toml",
  "MANIFEST.in",
  "LICENSE",
  "OPEN_SOURCE_SOFTWARE_NOTICE.md",
  "jiuwenswarm",
  "jiuwenbox",
];

/** Prints this marker when the headless process CLI is importable in the image. */
export const JIUWENSWARM_PROCESS_CLI_MARKER = "jiuwenswarm-process-cli";

/** Check both the lazy CLI entry point and its runtime dependency imports. */
export function jiuwenswarmProcessCliProbe(executable: string): { executable: string; args: string[] } {
  return {
    executable,
    args: [
      "-c",
      [
        "import os",
        "from tempfile import TemporaryDirectory",
        // Imports initialize SDK logs under cwd and harness logs under the data directory.
        "with TemporaryDirectory(prefix='evaluator-jiuwenswarm-probe-') as workdir:",
        "    os.chdir(workdir)",
        "    os.environ['HOME'] = workdir",
        "    os.environ['JIUWENSWARM_DATA_DIR'] = os.path.join(workdir, '.jiuwenswarm')",
        "    import jiuwenswarm.channels.process_cli.main",
        "    import jiuwenswarm.channels.process_cli.client",
        "    import jiuwenswarm.server.runtime.agent_adapter.interface_deep",
        "    import jiuwenswarm.agents.swarm.assembly",
        `    print(${JSON.stringify(JIUWENSWARM_PROCESS_CLI_MARKER)})`,
      ].join("\n"),
    ],
  };
}

export function jiuwenswarmDistributionProbe(executable: string, version: string) {
  return {
    executable,
    args: ["-I", "-c", [
      "import sys; from importlib import metadata",
      "versions = {p.metadata['Name'].lower(): p.version for p in metadata.distributions()}",
      "actual = versions.get('workswarm') or versions.get('jiuwenswarm')",
      "assert actual == sys.argv[1], f'JiuwenSwarm distribution version mismatch: expected {sys.argv[1]}, got {actual}'",
    ].join("; "), version],
  };
}

/** Build-time rewrite of the checkout's git-sourced `openjiuwen` requirement. */
export const jiuwenswarmRewriteRequirements = fileURLToPath(new URL("./assets/rewrite-requirements.mjs", import.meta.url));
const jiuwenswarmRwLockProbe = fileURLToPath(new URL("./assets/probe-rwlock.py", import.meta.url));

export interface JiuwenswarmCommand {
  readonly command: string;
  readonly source: string;
}

export class JiuwenswarmRuntimeError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "JiuwenswarmRuntimeError";
  }
}

export const JIUWENSWARM_PROCESS_CLI_NAME = "jiuwenswarm-process";

const PROCESS_CLI_NAME = JIUWENSWARM_PROCESS_CLI_NAME;

/**
 * Console script layout of the companion checkout's `uv sync` venv: POSIX
 * installs it under `.venv/bin`, Windows under `.venv\Scripts` with an
 * `.exe` suffix. The POSIX entry stays first so a checkout carrying both
 * resolves exactly as before.
 */
const VENV_SCRIPTS: readonly (readonly string[])[] = [
  [".venv", "bin", PROCESS_CLI_NAME],
  [".venv", "Scripts", `${PROCESS_CLI_NAME}.exe`],
  [".venv", "Scripts", PROCESS_CLI_NAME],
];

async function isExecutable(path: string): Promise<boolean> {
  return await access(path, constants.X_OK).then(() => true, () => false);
}

async function scanPath(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const pathEnv = env["PATH"] ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the headless `jiuwenswarm-process` CLI for launching attempts:
 * `JIUWENSWARM_BIN` explicitly (invalid → hard `ENV_RUNTIME_INSTALL_FAILED`), else the
 * companion checkout's `uv sync` venv (`JIUWENSWARM_CHECKOUT`), else PATH. Pure
 * path resolution — no version probe (the host runtime is trusted like pi). A
 * missing runtime returns undefined so prepare can report a precise error.
 */
export async function resolveJiuwenswarmCommand(
  env: NodeJS.ProcessEnv = process.env,
): Promise<JiuwenswarmCommand | undefined> {
  const explicit = env["JIUWENSWARM_BIN"];
  if (explicit !== undefined && explicit !== "") {
    if (!isAbsolute(explicit))
      throw new JiuwenswarmRuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        `JIUWENSWARM_BIN must be an absolute path, got ${JSON.stringify(explicit)}`,
      );
    if (!(await isExecutable(explicit)))
      throw new JiuwenswarmRuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        `JIUWENSWARM_BIN points to a missing or non-executable file: ${explicit}`,
      );
    return { command: explicit, source: "JIUWENSWARM_BIN" };
  }
  const checkout = env["JIUWENSWARM_CHECKOUT"];
  if (checkout !== undefined && checkout !== "") {
    for (const parts of VENV_SCRIPTS) {
      const candidate = join(checkout, ...parts);
      if (await isExecutable(candidate)) return { command: candidate, source: "JIUWENSWARM_CHECKOUT" };
    }
  }
  const found = await scanPath(process.platform === "win32" ? PROCESS_CLI_NAME + ".exe" : PROCESS_CLI_NAME, env);
  if (found !== undefined) return { command: found, source: `PATH:${PROCESS_CLI_NAME}` };
  return undefined;
}

/** Assets shared by externally prepared Python environments and managed releases. */
export async function jiuwenswarmRuntimeInstallation(signal: AbortSignal): Promise<RuntimeInstallation> {
  signal.throwIfAborted();
  const files = [...await stagingFiles(new URL("./assets/install.mjs", import.meta.url), ["yaml"]), ...searchToolFiles(),
    { source: jiuwenswarmMultimodalRunner, target: "jiuwenswarm/multimodal-runner.py" }, jiuwenswarmToolPolicy, ...pythonRelayFiles("jiuwenswarm")];
  const hash = createHash("sha256").update("jiuwenswarm-runtime-sdk-1");
  for (const file of files) {
    hash.update(file.target);
    await hashRuntimeSource(hash, file.source, signal);
  }
  hash.update(JIUWENSWARM_MIN_VERSION);
  const recipe = {
    files,
    commands: [],
    probes: [stagingProbe("jiuwenswarm/assets/install.mjs")],
  };
  hash.update(canonicalJson({ probes: recipe.probes }));
  return { ...recipe, id: `jiuwenswarm:${hash.digest("hex")}`, cacheName: `jiuwenswarm-${JIUWENSWARM_MIN_VERSION}` };
}

/** Validate the headless entry point when Docker builds a source checkout. */
async function resolveJiuwenswarmCheckout(path?: string): Promise<string> {
  const checkout = path ?? process.env["JIUWENSWARM_CHECKOUT"] ?? "";
  if (checkout === "")
    throw new JiuwenswarmRuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "docker jiuwenswarm requires JIUWENSWARM_CHECKOUT pointing at the pinned workswarm checkout",
    );
  if (!isAbsolute(checkout))
    throw new JiuwenswarmRuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      `JIUWENSWARM_CHECKOUT must be an absolute path, got ${JSON.stringify(checkout)}`,
    );
  for (const entry of JIUWENSWARM_DOCKER_SOURCE_ENTRIES) {
    const present = await access(join(checkout, entry), constants.R_OK).then(() => true, () => false);
    if (!present)
      throw new JiuwenswarmRuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        `JIUWENSWARM_CHECKOUT is not the pinned workswarm checkout: ${entry} is missing from ${checkout}`,
      );
  }
  return checkout;
}

/** Require portable wheels built from the companion checkout's Git-pinned SDK dependencies. */
async function resolveDependencyWheel(variable: string, distribution: string, checkout?: string): Promise<{ source: string; target: string }> {
  const directory = checkout === undefined ? undefined : join(checkout, ".evaluator-jiuwen-wheels");
  const entries = directory === undefined ? [] : await readdir(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const wheels = entries.filter(entry => entry.startsWith(`${distribution}-`) && entry.endsWith("-py3-none-any.whl"));
  if (wheels.length > 1) throw new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", `Multiple selected ${distribution} wheels`);
  const source = wheels[0] && directory ? join(directory, wheels[0]) : process.env[variable] ?? "";
  if (!isAbsolute(source) || !basename(source).startsWith(`${distribution}-`) || !source.endsWith("-py3-none-any.whl"))
    throw new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", `${variable} must point at an absolute pure Python wheel built from the checkout's pinned Git dependency`);
  if (!(await access(source, constants.R_OK).then(() => true, () => false)))
    throw new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", `${variable} wheel is missing or unreadable: ${source}`);
  return { source, target: `jiuwenswarm/deps/${basename(source)}` };
}

export function jiuwenswarmDependencyWheels(checkout?: string) {
  return Promise.all([
    resolveDependencyWheel("JIUWENSWARM_OPENJIUWEN_WHEEL", "openjiuwen", checkout),
    resolveDependencyWheel("JIUWENSWARM_INTELLI_ROUTER_WHEEL", "intelli_router", checkout),
  ]);
}

/** Bake the checkout, pinned dependency wheels, Linux uv and resources into the solver image. */
export async function jiuwenswarmDockerRuntimeInstallation(
  resourcesDir: string,
  signal: AbortSignal,
  selection?: { checkout: string; files: RuntimeInstallation["files"]; version: string },
): Promise<RuntimeInstallation> {
  signal.throwIfAborted();
  const checkout = await resolveJiuwenswarmCheckout(selection?.checkout);
  const [openjiuwenWheel, routerWheel] = await jiuwenswarmDependencyWheels(selection?.checkout);
  const [uv, stagingAssets, rewriteRequirements] = await Promise.all([
    resolveLinuxUvBinary(signal, message => new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", message)),
    stagingFiles(new URL("./assets/install.mjs", import.meta.url), ["yaml"]),
    readFile(jiuwenswarmRewriteRequirements, { signal }),
  ]);
  const home = `{root}/${JIUWENSWARM_DOCKER_HOME_TARGET}`;
  const source = `{root}/${JIUWENSWARM_DOCKER_SOURCE_TARGET}`;
  const uvBin = `{root}/${JIUWENSWARM_DOCKER_UV_TARGET}`;
  const uvEnv = {
    UV_PYTHON_INSTALL_DIR: "{root}/uv-python",
    UV_CACHE_DIR: "{root}/.uv-cache",
    // The build container may sit behind a slow egress (no proxy is forwarded
    // into image builds); the full dependency closure exceeds uv's 30s default.
    UV_HTTP_TIMEOUT: "300",
  };
  const files = [
    ...stagingAssets,
    ...searchToolFiles(),
    { source: jiuwenswarmMultimodalRunner, target: "jiuwenswarm/multimodal-runner.py" },
    jiuwenswarmToolPolicy, ...pythonRelayFiles("jiuwenswarm"),
    { source: jiuwenswarmRewriteRequirements, target: "jiuwenswarm/rewrite-requirements.mjs" },
    { source: jiuwenswarmRwLockProbe, target: "jiuwenswarm/probe-rwlock.py" },
    ...(selection?.files ?? JIUWENSWARM_DOCKER_SOURCE_ENTRIES.map(entry => ({
      source: join(checkout, entry),
      target: `${JIUWENSWARM_DOCKER_SOURCE_TARGET}/${entry}`,
    }))),
    { source: uv.path, target: JIUWENSWARM_DOCKER_UV_TARGET },
    { source: resourcesDir, target: JIUWENSWARM_DOCKER_RESOURCES_TARGET },
    openjiuwenWheel,
    routerWheel,
  ];
  const commands: RuntimeInstallation["commands"] = [
    {
      executable: "node",
      args: [
        "{root}/jiuwenswarm/rewrite-requirements.mjs",
        `${source}/pyproject.toml`,
        `{root}/${openjiuwenWheel.target}`,
        `{root}/${routerWheel.target}`,
      ],
      cwd: ".",
      env: {},
    },
    { executable: uvBin, args: ["venv", "--python", "3.12", home], cwd: ".", env: uvEnv },
    {
      executable: uvBin,
      args: ["pip", "install", "--override", `${source}/evaluator-overrides.txt`, "--python", `${home}/bin/python`, source],
      cwd: ".",
      env: uvEnv,
    },
    { executable: uvBin, args: ["cache", "clean"], cwd: ".", env: { UV_CACHE_DIR: uvEnv.UV_CACHE_DIR } },
  ];
  const probes: RuntimeInstallation["probes"] = [
    stagingProbe("jiuwenswarm/assets/install.mjs"),
    {
      executable: `${home}/bin/python`,
      args: ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)"],
    },
    jiuwenswarmProcessCliProbe(`${home}/bin/python`),
    ...(selection === undefined ? [] : [jiuwenswarmDistributionProbe(`${home}/bin/python`, selection.version)]),
    { executable: `${home}/bin/python`, args: ["{root}/jiuwenswarm/probe-rwlock.py"] },
  ];
  const hash = createHash("sha256").update("jiuwenswarm-docker-runtime-1").update(rewriteRequirements).update(uv.version);
  for (const file of files) {
    hash.update(file.target);
    await hashRuntimeSource(hash, file.source, signal);
  }
  hash.update(canonicalJson({ commands, probes }));
  return { id: `jiuwenswarm-docker:${hash.digest("hex")}`, cacheName: `jiuwenswarm-${selection?.version ?? "checkout"}`, files, commands, probes,
    ...(selection ? { dockerPlatform: "linux/amd64" } : {}) };
}

export function jiuwenswarmPythonPath(docker: boolean) {
  return JIUWENSWARM_DOCKER_HOME_TARGET + (!docker && process.platform === "win32" ? "/Scripts/python.exe" : "/bin/python");
}

/** Install the published distribution without the checkout's Git dependency overrides. */
export async function jiuwenswarmEnvironmentInstallation(
  resources: string | undefined, environment: string | undefined, signal: AbortSignal, version: string,
): Promise<RuntimeInstallation> {
  validateJiuwenswarmRelease(version);
  const docker = environment === "docker";
  const base = await jiuwenswarmRuntimeInstallation(signal);
  const files = [...base.files];
  const env: Record<string, string> = { UV_HTTP_TIMEOUT: "300" };
  let executable = process.env.UV_BIN || "uv";
  if (docker) {
    if (!resources) throw unavailable("jiuwenswarm", "Docker requires resolved JiuwenSwarm resources");
    const uv = await resolveLinuxUvBinary(signal, message => new JiuwenswarmRuntimeError("ENV_RUNTIME_INSTALL_FAILED", message));
    files.push({ source: uv.path, target: JIUWENSWARM_DOCKER_UV_TARGET },
      { source: resources, target: JIUWENSWARM_DOCKER_RESOURCES_TARGET });
    executable = "{root}/" + JIUWENSWARM_DOCKER_UV_TARGET;
    env.UV_PYTHON_INSTALL_DIR = "{root}/uv-python";
    env.UV_CACHE_DIR = "{root}/.uv-cache";
  }
  const python = "{root}/" + jiuwenswarmPythonPath(docker);
  const commands: RuntimeInstallation["commands"] = [
    { executable, args: ["venv", "--python", "3.12", "{root}/" + JIUWENSWARM_DOCKER_HOME_TARGET], cwd: ".", env },
    { executable, args: ["pip", "install", "--python", python, "workswarm==" + version], cwd: ".", env },
  ];
  if (docker) commands.push({ executable, args: ["cache", "clean"], cwd: ".", env });
  const probes = [...base.probes, jiuwenswarmDistributionProbe(python, version), jiuwenswarmProcessCliProbe(python)];
  const hash = createHash("sha256").update(base.id).update(canonicalJson({ commands, probes }));
  for (const file of files.slice(base.files.length)) await hashRuntimeSource(hash, file.source, signal);
  return {
    id: "jiuwenswarm-pypi:" + hash.digest("hex"), cacheName: "jiuwenswarm-" + version, files, commands, probes,
    ...(docker ? { dockerPlatform: "linux/amd64" } : {}),
  };
}
