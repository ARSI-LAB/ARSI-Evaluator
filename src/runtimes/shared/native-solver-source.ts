import { latestNpm, releaseInput, wantsLatest } from "./latest.js";
import { pythonProbe } from "./portable-spec.js";
import { packagePortable, verifiedArtifact } from "./portable-project.js";
import { DOCKER_PLATFORM, EVALUATOR_PYTHON_EXECUTABLE, PINNED_PYTHON_IMAGE } from "../../infrastructure/containers/runtime-contract.js";
import { installedDependencyDigest, recipeIdentity } from "./runtime-resolver.js";
import { mkdir, readFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { t } from "tar";
import type { ContainerPlatform, RuntimeInstallation } from "../../core/contracts/environment.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { RuntimeSupport } from "../../domains/harness/contracts/runtime.js";
import type { ExperimentCommandContext, SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { PluginFactoryContext } from "../../core/contracts/plugin.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import type { RuntimeProvenance } from "../../core/contracts/component.js";
import { expectRecord } from "../../core/validation/input.js";
import { copyRuntimeInventory, runtimeInventory, runtimeSourceIdentity, runRuntimeCommand, runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";
import { adapter as codex } from "../codex/adapter.js";
import { adapter as claudecode } from "../claudecode/adapter.js";
import { adapter as codebuddy } from "../codebuddy/adapter.js";
import { adapter as opencode } from "../opencode/adapter.js";
import { adapter as qwencode } from "../qwencode/adapter.js";
import { adapter as kimicode } from "../kimicode/adapter.js";
import { adapter as minimaxcode } from "../minimaxcode/adapter.js";
import { adapter as zcode } from "../zcode/adapter.js";
import { adapter as trae } from "../trae/adapter.js";
import type { NativeAdapter as Recipe } from "./runtime-adapter.js";
import {
  assertBinaryPlatform, binaryPlatform, exactNpmVersion, fileInfo, packageRoot, parseRuntimeSource, snapshotFiles, pathEntries, readPackage,
  prebuiltFiles, runtimeSourceFiles, unavailable, type RuntimeSource,
} from "./runtime-source.js";

const recipes = { codex, claudecode, codebuddy, opencode, qwencode, kimicode, minimaxcode, zcode, trae };

export type NativeSolverName = keyof typeof recipes;
export function isNativeSolver(name: string): name is NativeSolverName {
  return Object.hasOwn(recipes, name);
}
type Detected =
  | { kind: "custom"; root: string; entry: string; native: boolean; args: string[]; platform?: string;
      interpreter?: "python" | "python3"; singleFile?: boolean }
  | { kind: "checkout"; root: string; version?: string }
  | { kind: "package"; root: string; entry: string; version?: string; platform?: string; native?: boolean; vendor?: { name: string; root: string } }
  | { kind: "package-archive"; file: string; version: string }
  | { kind: "binary"; root: string; entry: string; platform: string; resources?: readonly string[] };

export async function pinnedVersion(name: NativeSolverName, signal: AbortSignal): Promise<string> {
  const recipe: Recipe = recipes[name];
  if (recipe.version !== undefined) return recipe.version;
  if (!recipe.pinnedVersion) throw unavailable(name, "no pinned release version");
  return recipe.pinnedVersion(signal);
}

async function official(name: NativeSolverName, version: string, signal: AbortSignal) {
  exactNpmVersion(version, name);
  const pinned = await pinnedVersion(name, signal);
  const recipe: Recipe = recipes[name];
  if (version !== pinned && !recipe.npm)
    throw unavailable(name, `no verified release mapping for ${version}; use runtime.path with a compatible checkout or release artifact`);
  return version === pinned;
}

function checkPolicy(name: NativeSolverName, config: Record<string, unknown>, pinned: boolean) {
  if (!pinned && recipes[name].requiresPatch?.some(field => config[field] !== undefined && config[field] !== "default"))
    throw unavailable(name, "the selected tool policy requires a version-specific patch; omit these options or select the pinned runtime");
}

function portable(name: NativeSolverName, found: Detected) {
  if (found.kind === "package" && !found.native && !found.vendor) {
    return readPackage(found.root).then(manifest => {
      if (Object.keys({ ...expectRecord(manifest?.dependencies ?? {}, "dependencies"),
        ...expectRecord(manifest?.optionalDependencies ?? {}, "optionalDependencies") }).length)
        throw unavailable(name, "local installation has external dependencies; supply a standalone artifact or runtime.path");
    });
  }
  if (found.kind !== "binary" && found.kind !== "package")
    throw unavailable(name, "local installation is not portable; select runtime.path for a rebuild");
}

const lockNames = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock)$/u;
const installer = "runtimes/shared/assets/native-source-install.mjs";
const npmFlags = ["--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];

// Freeze dependencies on the submitter. A worker must never resolve a range.
async function freezeNpm(name: NativeSolverName, stage: string, signal: AbortSignal, network?: NetworkAccess, refresh = false) {
  const install = (preference: string) => runRuntimeCommand({
    executable: "npm", args: ["install", "--package-lock-only", preference, ...npmFlags],
  }, stage, signal, network, "host");
  try {
    await install(refresh ? "--prefer-online" : "--prefer-offline");
  } catch (error) {
    // An externally resolved version can be newer than npm's cached registry index.
    if (refresh || !(error instanceof Error) || !/\bETARGET\b/u.test(error.message)) throw error;
    signal.throwIfAborted();
    await install("--prefer-online");
  }
  const lock = join(stage, "package-lock.json");
  const content = await readFile(lock, "utf8");
  if (/https?:\/\/[^/\s"]+@|[?&](?:token|password|access_token)=/iu.test(content))
    throw unavailable(name, "credentials in package lock");
  return lock;
}

export async function nativeRuntimeInput(name: NativeSolverName, source: RuntimeSource | undefined,
  directory: string, signal: AbortSignal, network?: NetworkAccess, environment = "docker",
  config: Record<string, unknown> = {}): Promise<SolverRuntimeInput | undefined> {
  const recipe = recipes[name];
  if (wantsLatest(source)) {
    if (recipe.release) {
      const { version, releaseLock } = await recipe.release.resolve(signal, network);
      return releaseInput(name, version, signal, undefined, await recipe.release.files(version, releaseLock, signal));
    }
    if (!recipe.npm) throw unavailable(name, "no latest release channel");
    const version = await latestNpm(recipe.npm, signal, network);
    return releaseInput(name, version, signal, await nativeRuntimeInput(name, { version, requested: "latest" }, directory, signal, network, environment, config));
  }
  if ("version" in source && source.releaseLock) {
    if (!recipe.release) throw unavailable(name, "unexpected runtime.releaseLock");
    const assets = await recipe.release.files(source.version, source.releaseLock, signal);
    return releaseInput(name, source.version, signal, undefined, assets);
  }
  // Older clients supplied a bare version even for releases outside the bundled mapping.
  if ("version" in source && recipe.release && source.version !== await pinnedVersion(name, signal)) {
    exactNpmVersion(source.version, name);
    const { version, releaseLock } = await recipe.release.resolve(signal, network, source.version);
    if (source.version !== version) throw unavailable(name, "no verified release mapping for " + source.version);
    return releaseInput(name, version, signal, undefined, await recipe.release.files(version, releaseLock, signal));
  }
  if ("version" in source && await official(name, source.version, signal)) {
    if (!recipe.npm) return;
    const base = await recipe.install(signal);
    const files = base.files.filter(file => ["package.json", "package-lock.json"].includes(file.target));
    if (files.length !== 2) throw unavailable(name, "missing pinned npm inputs");
    return { entry: "runtime", files: files.map(file => ({ ...file, target: "runtime/" + file.target })) };
  }
  checkPolicy(name, config, false);
  if ("path" in source && source.portable) {
    const root = await realpath(resolve(directory, source.path));
    if (!(await fileInfo(root))?.isDirectory()) throw unavailable(name, "runtime.portable requires a project directory");
    const files = source.build?.length ? await runtimeSourceFiles(root, "runtime", signal)
      : await prebuiltFiles(root, source.portable.files, signal);
    return packagePortable({ ...source, build: source.build ?? [] }, { entry: "runtime", files }, environment, signal);
  }
  const stage = await mkdtemp(join(tmpdir(), "evaluator-npm-input-"));
  const dispose = () => rm(stage, { recursive: true, force: true });
  try {
    if ("version" in source) {
      const manifest = join(stage, "package.json");
      await writeFile(manifest, JSON.stringify({ private: true, name: "arsi-evaluator-" + name, dependencies: { [recipe.npm!]: source.version } }));
      const lock = await freezeNpm(name, stage, signal, network, source.requested === "latest");
      return { entry: "runtime", files: [{ source: manifest, target: "runtime/package.json" },
        { source: lock, target: "runtime/package-lock.json" }], dispose };
    }
    const found = await discoverNativeSolver(name, source, directory, process.env, environment);
    if ("source" in source && environment === "docker") await portable(name, found);
    if (found.kind === "package-archive") {
      const filename = basename(found.file);
      const entry = "runtime/" + filename;
      const files = [{ source: found.file, target: entry }];
      const manifest = join(stage, "package.json");
      await writeFile(manifest, JSON.stringify({ private: true, dependencies: { [recipe.npm!]: "file:candidate/" + filename } }));
      await mkdir(join(stage, "candidate"));
      await copyRuntimeInventory(await runtimeInventory({ id: name, files: [{ source: found.file, target: "candidate/" + filename }],
        commands: [], probes: [] }, "source", signal), stage, signal);
      const lock = await freezeNpm(name, stage, signal, network);
      return { entry, files: [...files, { source: manifest, target: "runtime/package.json" },
        { source: lock, target: "runtime/package-lock.json" }], dispose };
    }
    if (found.kind === "custom" && found.singleFile) {
      const entry = "runtime/" + found.entry;
      return { entry, files: [{ source: join(found.root, found.entry), target: entry }], dispose };
    }
    if (found.kind === "binary") {
      return { ...await binaryInput(found, signal), dispose };
    }
    if (found.kind === "checkout") {
      // Avoid shipping stale outputs when the supplied tree is a source archive without .git.
      const files = await runtimeSourceFiles(found.root, "runtime", signal, "checkout", recipe.checkoutOutputs);
      return { entry: "runtime", files, dispose };
    }
    const files = found.kind === "custom" && "path" in source && !source.build
      ? await runtimeSourceFiles(found.root, "runtime", signal, "package") : await selectedTree(found, "runtime", signal);
    if (found.kind === "package" && !found.native && !found.vendor && recipe.npm &&
        !files.some(file => ["runtime/package-lock.json", "runtime/npm-shrinkwrap.json"].includes(file.target))) {
      const manifest = await readPackage(found.root);
      if (manifest && (manifest.dependencies || manifest.optionalDependencies)) {
        const inventory = await runtimeInventory({ id: name, files, commands: [], probes: [] }, "source", signal);
        await copyRuntimeInventory(inventory, stage, signal);
        const root = join(stage, "runtime");
        const lock = await freezeNpm(name, root, signal, network);
        files.push({ source: lock, target: "runtime/package-lock.json" });
      }
    }
    return { entry: "runtime", files, dispose };
  } catch (error) { await dispose(); throw error; }
}

async function selectedTree(found: Exclude<Detected, { kind: "binary" | "package-archive" }>, target: string, signal: AbortSignal) {
  const files = await runtimeSourceFiles(found.root, target, signal, found.kind === "custom" ? "checkout" : found.kind);
  if (found.kind === "package" && found.vendor)
    files.push(...await runtimeSourceFiles(found.vendor.root, `${target}/node_modules/${found.vendor.name}`, signal, "package"));
  return files;
}

async function npmArchiveVersion(file: string, npm: string) {
  let manifest: Promise<Record<string, unknown>> | undefined;
  let invalid = false;
  await t({ file, strict: true, onReadEntry(entry) {
    if (entry.path !== "package/package.json") return;
    if (manifest || entry.type !== "File" || entry.size > 1024 * 1024) { invalid = true; return; }
    manifest = (async () => {
      const chunks: Buffer[] = [];
      for await (const bytes of entry) chunks.push(Buffer.from(bytes));
      return expectRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")), "npm archive manifest");
    })();
    void manifest.catch(() => undefined);
  } });
  if (!manifest || invalid) return undefined;
  const selected = await manifest;
  return selected.name === npm && typeof selected.version === "string" ? exactNpmVersion(selected.version, npm) : undefined;
}

async function binaryInput(found: Extract<Detected, { kind: "binary" }>, signal: AbortSignal) {
  const entry = "runtime/" + found.entry;
  const path = join(found.root, found.entry);
  const files = [{ source: path, target: entry }];
  if (found.resources)
    files.push(...await companionFiles(found.resources, dirname(path), found.entry.includes("/") ? "runtime/bin" : "runtime", signal));
  return { entry: found.entry.includes("/") ? "runtime" : entry, files };
}

async function companionFiles(resources: readonly string[], directory: string, prefix: string, signal: AbortSignal) {
  const files: RuntimeInstallation["files"] = [];
  for (const companion of resources) {
    const target = `${prefix}/${companion}`;
    const source = join(directory, companion);
    const info = await fileInfo(source);
    if (info?.isDirectory()) files.push(...await runtimeSourceFiles(source, target, signal, "package"));
    else if (info?.isFile()) files.push({ source, target });
  }
  return files;
}

async function detectArtifact(name: string, root: string, artifact: { entry: string; required: string }): Promise<Detected> {
  if (!(await fileInfo(join(root, artifact.required)))?.isFile())
    throw unavailable(name, "built CLI is missing " + artifact.required + "; supply the complete dist directory or source checkout");
  return { kind: "package", root, entry: artifact.entry };
}

// Only recognize an actual package entry. A random adjacent script must never
// select an unrelated CLI, or pull its parent directory into the archive.
async function declaredPackage(name: NativeSolverName, file: string, environment: string, target?: ContainerPlatform) {
  const recipe = recipes[name];
  if (!recipe.npm) return;
  const root = await packageRoot(file, recipe.npm);
  if (!root || !file.startsWith(root + sep)) return;
  const selected = await detect(name, root, environment, target);
  if (selected.kind !== "package" || join(root, selected.entry) !== file)
    throw unavailable(name, "the file is not the package CLI entry; supply runtime.path and runtime.entry for a custom project");
  return selected;
}

function scriptInterpreter(file: string, environment: string) {
  if (/\.py$/iu.test(file)) return process.platform === "win32" && environment === "local" ? "python" as const : "python3" as const;
}

async function detect(name: NativeSolverName, path: string, environment: string, target?: ContainerPlatform, build = false): Promise<Detected> {
  const recipe: Recipe = recipes[name];
  const root = await realpath(path).catch((cause: unknown) => {
    throw new Error(`${name}: runtime path is not readable: ${path}`, { cause });
  });
  const info = await fileInfo(root);
  if (info?.isDirectory()) {
    if (recipe.checkout && (await Promise.all(recipe.checkout.map(mark => fileInfo(join(root, mark))))).every(mark => mark?.isFile()) &&
      (!recipe.checkoutLocks || (await Promise.all(recipe.checkoutLocks.map(mark => fileInfo(join(root, mark))))).some(mark => mark?.isFile()))) {
      const version = (await readPackage(join(root, recipe.project ?? ".")))?.version;
      return { kind: "checkout", root, ...(typeof version === "string" && version !== "0.0.0" ? { version } : {}) };
    }
    const manifest = await readPackage(root);
    if (build && manifest && (!recipe.npm || manifest.name !== recipe.npm) && manifest.bin && typeof manifest.bin === "object") {
      const entries = new Set(recipe.executable.map(key => (manifest.bin as Record<string, unknown>)[key])
        .filter((entry): entry is string => typeof entry === "string").map(entry => runtimeRelativePath(entry.replace(/^\.\//u, ""))));
      if (entries.size > 1) throw unavailable(name, "multiple CLI entries match; supply runtime.entry");
      const [entry] = entries;
      if (entry) {
        const interpreter = scriptInterpreter(entry, environment);
        return { kind: "custom", root, entry, native: !interpreter && !/\.[cm]?js$/iu.test(entry), args: [],
          ...(interpreter ? { interpreter } : {}) };
      }
    }
    if (recipe.npm && manifest?.name === recipe.npm) {
      const raw = typeof manifest.bin === "string" ? manifest.bin
        : recipe.executable.map(bin => (manifest.bin as Record<string, unknown> | undefined)?.[bin]).find(bin => typeof bin === "string");
      const preferred = recipe.entry?.slice(`node_modules/${recipe.npm}/`.length);
      const choices = [preferred, raw].filter((entry): entry is string => typeof entry === "string" &&
        !entry.startsWith("/") && !entry.includes("\\") && !entry.includes(":") && !entry.split("/").includes(".."));
      for (const entry of choices) {
        const path = join(root, entry);
        if (!(await fileInfo(path))?.isFile()) continue;
        const platform = await binaryPlatform(path);
        if (!platform && !/\.(?:[cm]?js)$/iu.test(entry) && entry !== recipe.javascriptEntry) continue;
        if (platform) assertBinaryPlatform(name, platform, environment, target);
        const vendor = !platform ? await recipe.platformPackage?.(root, manifest, environment, target) : undefined;
        if (recipe.nativeNpm && !platform)
          throw unavailable(name, "the selected package has no installed native binary; supply a compatible binary or checkout");
        return { kind: "package", root, entry: entry.replace(/^\.\//u, ""),
          ...(platform === undefined ? {} : { platform, native: true }), ...vendor,
          ...(typeof manifest.version === "string" ? { version: manifest.version } : {}) };
      }
    }
    if (recipe.artifact && (await fileInfo(join(root, recipe.artifact.entry)))?.isFile())
      return detectArtifact(name, root, recipe.artifact);
    for (const executable of recipe.executable) {
      for (const relative of [executable, executable + ".exe", "bin/" + executable, "bin/" + executable + ".exe"]) {
        if ((await fileInfo(join(root, relative)))?.isFile()) {
          const platform = await binaryPlatform(join(root, relative));
          if (!platform) continue;
          assertBinaryPlatform(name, platform, environment, target);
          return { kind: "binary", root, entry: relative, platform, ...(recipe.resources ? { resources: recipe.resources } : {}) };
        }
      }
    }
  } else if (info?.isFile()) {
    if (recipe.artifact && basename(root) === recipe.artifact.entry) return detectArtifact(name, dirname(root), recipe.artifact);
    if (recipe.npm && root.toLowerCase().endsWith(".tgz")) {
      const version = await npmArchiveVersion(root, recipe.npm);
      if (version) return { kind: "package-archive", file: root, version };
    }
    const platform = await binaryPlatform(root);
    if (platform) {
      assertBinaryPlatform(name, platform, environment, target);
      return { kind: "binary", root: dirname(root), entry: basename(root), platform, ...(recipe.resources ? { resources: recipe.resources } : {}) };
    }
    const pkg = await declaredPackage(name, root, environment, target);
    if (pkg) return pkg;
    if (/\.(?:[cm]?js|py)$/iu.test(root)) {
      const interpreter = scriptInterpreter(root, environment);
      return { kind: "custom", root: dirname(root), entry: basename(root), native: false, args: [], singleFile: true,
        ...(interpreter ? { interpreter } : {}) };
    }
  }
  throw unavailable(name, "runtime layout could not be recognized; pass a supported checkout, installed package directory or compatible native executable");
}

export async function discoverNativeSolver(name: NativeSolverName, source: Exclude<RuntimeSource, { version: string }>,
  directory: string, env: NodeJS.ProcessEnv, environment: string, target?: ContainerPlatform): Promise<Detected> {
  if ("path" in source && source.entry) {
    const root = await realpath(resolve(directory, source.path));
    if (!(await fileInfo(root))?.isDirectory()) throw unavailable(name, "custom runtime.path must be a directory");
    const { executable } = source.entry;
    const interpreter = executable === "python" || executable === "python3" ? executable : undefined;
    const native = executable !== "node" && !interpreter;
    const entry = native ? source.entry.executable : source.entry.args[0]!;
    const args = native ? source.entry.args : source.entry.args.slice(1);
    let platform: string | undefined;
    if (!source.build) {
      const path = join(root, entry);
      if (!(await fileInfo(path))?.isFile()) throw unavailable(name, "missing custom entry " + entry);
      if (native) platform = await binaryPlatform(path);
      if (platform) assertBinaryPlatform(name, platform, environment, target);
    }
    return { kind: "custom", root, entry, args, native, ...(platform ? { platform } : {}), ...(interpreter ? { interpreter } : {}) };
  }
  if ("path" in source) {
    const detected = await detect(name, resolve(directory, source.path), environment, target, !!source.build);
    if (source.build && detected.kind !== "checkout" && !(detected.kind === "custom" && !detected.singleFile))
      throw unavailable(name, "runtime.build requires a recognized source checkout or an explicit runtime.entry");
    return detected;
  }
  const recipe: Recipe = recipes[name];
  const [entry] = await pathEntries(recipe.executable, env);
  if (!entry) throw unavailable(name, `no local installation found on PATH (${recipe.executable.join(", ")}); set runtime.path explicitly`);
  // Platform packages can have the same npm name as the launcher. A real
  // executable on PATH is already the selected entry, even under node_modules.
  if (recipe.npm && !(await binaryPlatform(entry))) {
    const root = await packageRoot(entry, recipe.npm);
    if (root) return detect(name, root, environment, target);
  }
  return detect(name, entry, environment, target);
}

export function inspectionPlatform(experiment: Pick<ExperimentCommandContext["experiment"], "environment">): ContainerPlatform | undefined {
  const platform = experiment.environment.config.platform;
  return experiment.environment.name === "docker" && (platform === "linux/amd64" || platform === "linux/arm64") ? platform : undefined;
}

export function nativeRuntimeSupport(name: NativeSolverName): RuntimeSupport {
  const adapter: Recipe = recipes[name];
  return {
    async latest(signal, network) {
      if (adapter.release) return adapter.release.resolve(signal, network);
      if (adapter.npm) return latestNpm(adapter.npm, signal, network);
      throw unavailable(name, "no latest release channel");
    },
    async requiresLock(version, signal) {
      return !!adapter.release && version !== await pinnedVersion(name, signal);
    },
    async pin(version, signal, network) {
      if (!adapter.release || version === await pinnedVersion(name, signal)) return;
      const resolved = await adapter.release.resolve(signal, await network(), version);
      if (resolved.version !== version) throw unavailable(name, "no verified release mapping for " + version);
      return resolved.releaseLock;
    },
    async resolve({ solver, directory, environment, platform, signal, candidateSource }, config) {
      if (candidateSource && config.path === undefined && (config.entry || config.build || config.portable)) {
        // The Application owns the checkout. Validate commands now and resolve files once it binds the candidate.
        const pending = parseRuntimeSource({ ...config, path: "." }, true);
        if (!pending || !("path" in pending)) throw unavailable(name, "invalid candidate source");
        checkPolicy(name, solver.config ?? {}, false);
        if (pending.portable && (environment !== "docker" || platform === "linux/arm64"))
          throw unavailable(name, "runtime.portable requires a Docker linux/amd64 target");
        return { inspection: { harness: name, source: "path", kind: "checkout", status: "recognized" } };
      }
      const source = parseRuntimeSource(config, true);
      const experiment = { environment: { name: environment, config: platform ? { platform } : {} } };
      const inspection = await inspectNativeSolver(name, source, {
        directory, experiment, environment: process.env, signal,
      }, solver.config);
      if (!source || "version" in source || inspection.status !== "recognized") return { inspection };
      const found = await discoverNativeSolver(name, source, directory, process.env, environment, inspectionPlatform(experiment));
      if (found.kind === "package" && found.vendor)
        throw unavailable(name, "the selected launcher needs its platform package; select the native executable or a release version");
      if (found.kind === "package-archive") return { inspection, path: found.file };
      if (found.kind === "custom" && found.singleFile) return { inspection, path: join(found.root, found.entry) };
      if (found.kind === "binary") {
        if ("path" in source && (await fileInfo(source.path))?.isDirectory())
          return { inspection, path: found.root, inventory: async () => (await binaryInput(found, signal)).files };
        if (found.resources?.length)
          throw unavailable(name, "Use runtime.path with the full CLI directory including companion files");
        return { inspection, path: join(found.root, found.entry) };
      }
      const outputs = "path" in source && !source.build ? source.portable?.files : undefined;
      return { inspection, path: found.root,
        inventory: () => snapshotFiles(found.root, signal, false, outputs, found.kind === "checkout" ? adapter.checkoutOutputs : undefined) };
    },
  };
}

export async function inspectNativeSolver(name: NativeSolverName, source: RuntimeSource | undefined,
  context: { directory: string; experiment: Pick<ExperimentCommandContext["experiment"], "environment">; environment: NodeJS.ProcessEnv; signal: AbortSignal }, config: Record<string, unknown> = {}): Promise<SolverRuntimeInspection> {
  const selection = source === undefined ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
  try {
    if (source === undefined || "version" in source) {
      const version = source?.version ?? "latest";
      const release = recipes[name].release;
      if (source?.releaseLock) {
        if (!release) throw unavailable(name, "unexpected runtime.releaseLock");
        await release.files(version, source.releaseLock, context.signal);
      }
      if (version !== "latest" && release) exactNpmVersion(version, name);
      else if (version !== "latest") checkPolicy(name, config, await official(name, version, context.signal));
      const target = inspectionPlatform(context.experiment);
      if (target && recipes[name].releasePlatform && target !== recipes[name].releasePlatform)
        throw unavailable(name, "the verified release only provides a Linux amd64 artifact");
      const buildSystem = recipes[name].releaseBuildSystem;
      return { harness: name, source: selection, kind: "managed", status: "recognized", version,
        ...(buildSystem ? { preparation: "build" as const, buildSystem } :
          { preparation: "install" as const }) };
    }
    checkPolicy(name, config, false);
    const found = await discoverNativeSolver(name, source, context.directory, context.environment, context.experiment.environment.name,
      inspectionPlatform(context.experiment));
    const packaged = "path" in source && source.portable;
    if (packaged && (context.experiment.environment.name !== "docker" || inspectionPlatform(context.experiment) === "linux/arm64"))
      throw unavailable(name, "runtime.portable requires a Docker linux/amd64 target");
    const local = "source" in source && context.experiment.environment.name === "local";
    if ("source" in source && !local) await portable(name, found);
    const build = found.kind === "checkout" || ("build" in source && source.build !== undefined);
    const buildSystem = found.kind === "custom" || ("build" in source && source.build) ? "custom" : recipes[name].buildSystem;
    let lock: string | undefined;
    if (found.kind === "checkout") {
      for (const path of recipes[name].checkoutLocks ?? recipes[name].checkout ?? []) {
        if (lockNames.test(path) && (await fileInfo(join(found.root, path)))?.isFile()) { lock = path; break; }
      }
    }
    return { harness: name, source: selection, kind: found.kind === "custom" ? build ? "checkout" : "package" :
      found.kind === "package-archive" ? "package" : found.kind, status: "recognized",
      preparation: local ? "reuse" : build ? "build" : found.kind === "binary" ? "copy" : "install",
      reproducibility: !packaged && (local || ("build" in source && source.build) || (found.kind === "custom" && !found.platform))
        ? "limited" : "pending",
      ...(build && buildSystem ? { buildSystem } : {}), ...(lock ? { dependencyLock: lock } : {}),
      ...("version" in found && found.version ? { version: found.version } : {}),
      ...("platform" in found && found.platform ? { artifactPlatform: found.platform } : {}) };
  } catch (error) {
    context.signal.throwIfAborted();
    return { harness: name, source: selection, kind: "unknown", status: "unavailable",
      diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export function splitRuntimeConfig(value: unknown, name: string) {
  const { runtime, ...config } = expectRecord(value, name + " config");
  return { runtime, config };
}

export type NativeRuntimeProvider = {
  runtimeInstallation(signal: AbortSignal): Promise<RuntimeInstallation>;
  provenance(signal: AbortSignal): Promise<RuntimeProvenance>;
  dispose(): Promise<void>;
};

const releaseManifest = /^(?:release|source)-lock\.json$/u;

async function lockIdentity(files: RuntimeInstallation["files"], signal: AbortSignal) {
  const dependencies = [];
  for (const file of files) {
    if (!lockNames.test(file.target) && !/(?:release|source)-lock\.json$/u.test(file.target)) continue;
    const content = await readFile(file.source, { encoding: "utf8", signal });
    if (/(?:package-lock\.json|npm-shrinkwrap\.json)$/u.test(file.target)) {
      const packages = JSON.parse(content).packages;
      if (packages) {
        const pins = Object.keys(packages).filter(Boolean).sort().map(key => {
          const { version, integrity, resolved } = packages[key];
          return [key, version ?? null, integrity ?? resolved ?? null];
        });
        dependencies.push([file.target, pins]);
        continue;
      }
    }
    dependencies.push([file.target, content]);
  }
  return dependencies.length ? fingerprintConfig(dependencies) : undefined;
}

export function createNativeRuntimeProvider(name: NativeSolverName, source: RuntimeSource,
  runtime: PluginFactoryContext, config: Record<string, unknown>, install = recipes[name].install): NativeRuntimeProvider {
  const recipe = recipes[name];
  let stage: string | undefined;
  let pending: Promise<{ installation: RuntimeInstallation; provenance: RuntimeProvenance }> | undefined;

  async function prepare(signal: AbortSignal) {
    const frozenRelease = recipe.release && "version" in source && runtime.solverRuntimeBinding
      ? { root: runtime.solverRuntimeBinding.path, version: source.version } : undefined;
    // Portable projects are compiled once on the submitter. Never execute their
    // build on a worker or resolve files from a submitter path after staging.
    const artifact = "path" in source && source.portable
      ? await verifiedArtifact({ ...source, build: source.build ?? [] }, runtime.solverRuntimeBinding?.path,
          runtime.environmentName ?? "local", signal)
      : undefined;
    const base = await install(signal, frozenRelease);
    const pinned = "version" in source && (frozenRelease !== undefined || await official(name, source.version, signal));
    checkPolicy(name, config, pinned);
    const selection = "version" in source ? source.requested ?? "version" : "path" in source ? "path" : "local";
    const direct = selection === "local" && runtime.environmentName === "local";
    let installation = base;
    let version: string | undefined;
    let kind = "managed";
    let limited = direct;
    let localDependencies: string | undefined;
    let selectedFiles: RuntimeInstallation["files"] = [];
    if (pinned) {
      version = source.version;
      selectedFiles = base.files;
      if (runtime.solverRuntimeBinding && recipe.npm) {
        const root = runtime.solverRuntimeBinding.path;
        const replace = (file: RuntimeInstallation["files"][number]) => ["package.json", "package-lock.json"].includes(file.target)
          ? { ...file, source: join(root, file.target) } : file;
        selectedFiles = base.files.map(replace);
        if (recipe.requiresPatch && await lockIdentity(base.files, signal) !== await lockIdentity(selectedFiles, signal))
          throw unavailable(name, "cannot apply a capability patch to a different release lock");
        installation = { ...base, files: selectedFiles };
      }
    } else {
      stage = await mkdtemp(join(tmpdir(), "evaluator-selected-"));
      const input = direct || runtime.solverRuntimeBinding ? undefined :
        await nativeRuntimeInput(name, source, runtime.configDirectory, signal, runtime.network, runtime.environmentName, config);
      let root = runtime.solverRuntimeBinding?.path;
      if (input) {
        try {
          const inventory = await runtimeInventory({ id: name, files: input.files, commands: [], probes: [] }, "source", signal);
          await copyRuntimeInventory(inventory, stage, signal);
          root = join(stage, input.entry);
        } finally { await input.dispose?.(); }
      }
      const plan: Record<string, unknown> = { name, probe: recipe.probe, nativeNpm: recipe.nativeNpm,
        postinstall: recipe.postinstall, rebuild: recipe.rebuild, executableResources: recipe.executableResources };
      const commands: RuntimeInstallation["commands"] = [];
      let platform: string | undefined;
      let dockerPython = false;
      let tools: readonly string[] | undefined;
      const npmCi = (cwd = ".") => commands.push({ executable: "npm", args: ["ci", ...npmFlags], cwd });
      if ("version" in source) {
        if (!root) throw unavailable(name, "missing frozen release");
        version = source.version;
        selectedFiles = ["package.json", "package-lock.json"].map(target => ({ source: join(root, target), target }));
        npmCi();
        Object.assign(plan, { kind: "official", npm: recipe.npm, entry: recipe.entry });
      } else {
        const request = root ? { ...source, path: root } : source;
        if (artifact && "build" in request) delete request.build;
        const found = await discoverNativeSolver(name, request,
          runtime.configDirectory, process.env, runtime.environmentName ?? "local", artifact ? DOCKER_PLATFORM : undefined);
        version = "version" in found ? found.version : undefined;
        platform = "platform" in found ? found.platform : undefined;
        kind = found.kind;
        if (direct) {
          if (found.kind !== "binary" && found.kind !== "package" && !(found.kind === "custom" && found.singleFile))
            throw unavailable(name, "expected an installed CLI");
          if (found.kind === "custom" && found.interpreter) plan.interpreter = found.interpreter;
          const entry = join(found.root, found.entry);
          selectedFiles = found.kind === "package" ? await selectedTree(found, "candidate", signal) : [{ source: entry, target: "candidate/" + found.entry }];
          localDependencies = await installedDependencyDigest(found.kind === "package" ? found.root : undefined, signal);
          const entryInventory = await runtimeInventory({ id: name, files: [{ source: entry, target: "entry" }], commands: [], probes: [] }, "source", signal);
          Object.assign(plan, { entryDigest: entryInventory.files[0]?.digest, localDependencies, kind: "local", native: found.kind === "binary" || found.native, entry });
        } else if (found.kind === "custom" && "path" in source) {
          const build = artifact ? [] : source.build ?? [];
          // A directly executable script can still depend on a host interpreter.
          limited = !artifact && (build.length > 0 || !found.platform);
          if (artifact) {
            if (found.native && !found.platform) throw unavailable(name, "portable entry must be native, Node or Python");
            platform = artifact.identity.runtimePlatform;
            selectedFiles = artifact.input.files.map(file => ({ ...file, target: "source/" + file.target.slice("runtime/".length) }));
          } else {
            selectedFiles = found.singleFile ? [{ source: join(found.root, found.entry), target: "source/" + found.entry }]
              : await runtimeSourceFiles(found.root, "source", signal, "snapshot");
          }
          if (found.interpreter) {
            dockerPython = runtime.environmentName === "docker";
            plan.interpreter = dockerPython ? EVALUATOR_PYTHON_EXECUTABLE : found.interpreter;
            if (artifact) plan.isolatedPython = true;
          }
          plan.build = build;
          if (build.some(command => command.executable === "cargo")) tools = ["cargo", "build-essential", "pkg-config", "libssl-dev"];
          Object.assign(plan, { kind, entry: "source/" + found.entry, native: found.native, args: found.args });
        } else if (found.kind === "package-archive") {
          selectedFiles = ["package.json", "package-lock.json"].map(target => ({ source: join(dirname(found.file), target), target }));
          selectedFiles.push({ source: found.file, target: "candidate/" + basename(found.file) });
          npmCi();
          Object.assign(plan, { kind: "official", npm: recipe.npm, entry: recipe.entry });
        } else if (found.kind === "binary") {
          selectedFiles.push({ source: join(found.root, found.entry), target: "candidate/" + found.entry });
          if (found.resources) selectedFiles.push(...await companionFiles(found.resources, dirname(join(found.root, found.entry)),
            found.entry.includes("/") ? "candidate/bin" : "candidate", signal));
          Object.assign(plan, { kind, entry: "candidate/" + found.entry, native: true });
        } else if (found.kind === "checkout") {
          selectedFiles = await runtimeSourceFiles(found.root, "source", signal, "snapshot", recipe.checkoutOutputs);
          tools = recipe.systemPackages;
          if ("build" in source && source.build) {
            limited = true;
            plan.build = source.build;
          }
          plan.kind = kind;
        } else if (found.kind === "package") {
          selectedFiles = await selectedTree(found, "candidate", signal);
          if (!found.native && !found.vendor && recipe.npm &&
            selectedFiles.some(f => ["candidate/package-lock.json", "candidate/npm-shrinkwrap.json"].includes(f.target))) npmCi("candidate");
          Object.assign(plan, { kind, entry: "candidate/" + found.entry, native: found.native, bundledPlatform: !!found.vendor });
        } else throw unavailable(name, "unexpected custom runtime");
      }
      if (!artifact && runtime.environmentName === "docker" && "build" in source &&
          source.build?.some(step => step.executable === "python" || step.executable === "python3")) {
        dockerPython = true;
        plan.python = EVALUATOR_PYTHON_EXECUTABLE;
      }
      const planPath = join(stage, "selection.json");
      await writeFile(planPath, JSON.stringify({ ...plan, version }));
      const files = [...(base.launcherFiles ?? base.files)];
      files.push({ source: fileURLToPath(new URL("./assets/native-source-install.mjs", import.meta.url)), target: installer },
        { source: planPath, target: "selection.json" });
      if (plan.kind === "checkout" && recipe.builder) files.push({
        source: fileURLToPath(recipe.builder), target: "runtimes/shared/assets/build-checkout.mjs",
      });
      if (!direct) files.push(...selectedFiles);
      commands.push(...(base.launcherCommands ?? []), { executable: "node", args: [installer, "prepare"] });
      installation = { id: name + ":selected" + (dockerPython ? ":" + PINNED_PYTHON_IMAGE : ""), cacheName: name, files, commands,
        ...(dockerPython ? { dockerPython: true } : {}),
        probes: [...(dockerPython ? [pythonProbe()] : []), { executable: "node", args: [installer, "probe"] }],
        ...(platform && runtime.environmentName === "docker" ? { dockerPlatform: platform as ContainerPlatform } : {}),
        ...(tools ? { dockerPackages: [...tools] } : {}) };
    }
    const inventory = await runtimeInventory(installation, "source", signal);
    const dependencies = localDependencies ?? await lockIdentity(selectedFiles, signal);
    const sourceInventory = direct ? await runtimeInventory({ id: name, files: selectedFiles, commands: [], probes: [] }, "source", signal) : inventory;
    const releaseLock = selectedFiles.find(file => file.target === "package-lock.json");
    const release = "version" in source && recipe.npm && releaseLock
      ? JSON.parse(await readFile(releaseLock.source, { encoding: "utf8", signal })).packages?.["node_modules/" + recipe.npm] : undefined;
    if (release && "version" in source && release.version !== source.version)
      throw unavailable(name, "package lock does not match the requested version");
    const sourceDigest = "version" in source ? fingerprintConfig({ name, version: source.version,
      // The transport archive can also contain mutable solver resources.
      integrity: release?.integrity ?? inventory.files.find(file => releaseManifest.test(file.target))?.digest ?? null }) :
      runtimeSourceIdentity(sourceInventory, selectedFiles.filter(f => !lockNames.test(f.target)).map(f => f.target), version);
    const patch = inventory.files.find(file => file.target === "capability-patch.json");
    const provenance: RuntimeProvenance = {
      harness: name, runtimeSelection: selection, runtimeKind: kind, runtimeContent: inventory.identity,
      runtimeRecipeContent: recipeIdentity(installation, inventory, pinned
        ? selectedFiles.filter(file => ["package.json", "package-lock.json"].includes(file.target)) : selectedFiles),
      ...(artifact ? { runtimeArtifactMode: "portable" } :
        kind === "checkout" || (kind === "managed" && recipe.releaseBuildSystem) || ("build" in source && source.build)
          ? { runtimeArtifactMode: "built-on-target" } : {}),
      runtimeSourceContent: sourceDigest, runtimeReproducibility: limited ? "limited" : "locked",
      ...(dependencies ? { runtimeDependencyContent: dependencies } : {}),
      ...artifact?.identity,
      ...(version ? { harnessVersion: version } : {}), ...(patch ? { capabilityPatchSha256: patch.digest } : {}),
    };
    return { installation, provenance };
  }
  async function clean() {
    if (stage) await rm(stage, { recursive: true, force: true });
    stage = undefined;
  }
  function resolveRuntime(signal: AbortSignal) {
    signal.throwIfAborted();
    return pending ??= prepare(signal).catch(async error => {
      await clean();
      pending = undefined;
      throw error;
    });
  }
  return {
    runtimeInstallation: async signal => (await resolveRuntime(signal)).installation,
    provenance: async signal => (await resolveRuntime(signal)).provenance,
    async dispose() { await pending?.catch(() => undefined); await clean(); },
  };
}
