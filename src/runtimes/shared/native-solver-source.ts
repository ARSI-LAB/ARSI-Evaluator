import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { t } from "tar";
import type { ContainerPlatform, RuntimeInstallation } from "../../core/contracts/environment.js";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { ExperimentCommandContext, SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { PluginFactoryContext } from "../../core/contracts/plugin.js";
import type { Solver } from "../../core/contracts/solver.js";
import { expectRecord } from "../../core/validation/input.js";
import { copyRuntimeInventory, runtimeInventory, runtimeSourceIdentity, runRuntimeCommand } from "../../infrastructure/runtime-installation/install.js";
import { CODEX_ENTRY, CODEX_VERSION } from "../codex/runtime.js";
import { CLAUDE_CODE_ENTRY, CLAUDE_CODE_VERSION } from "../claudecode/runtime.js";
import { CODEBUDDY_ENTRY, CODEBUDDY_VERSION } from "../codebuddy/runtime.js";
import { TRAE_VERSION } from "../trae/runtime.js";
import { ZCODE_ENTRY, readZCodeSourceLock } from "../zcode/runtime.js";
import { nativeCodeVersions } from "./native-code-runtime.js";
import {
  assertBinaryPlatform, binaryPlatform, exactNpmVersion, fileInfo, packageRoot, pathEntries, readPackage,
  runtimeSourceFiles, unavailable, type RuntimeSource,
} from "./runtime-source.js";

type Recipe = {
  version?: string;
  executable: readonly string[];
  npm?: string;
  entry?: string;
  checkout?: readonly string[];
  systemPackages?: readonly string[];
};

const recipes = {
  codex: { version: CODEX_VERSION, executable: ["codex"], npm: "@openai/codex", entry: CODEX_ENTRY,
    checkout: ["codex-rs/Cargo.toml", "codex-rs/Cargo.lock", "codex-rs/cli/Cargo.toml"],
    systemPackages: ["build-essential", "clang", "cmake", "curl", "git", "libssl-dev", "pkg-config", "python3"] },
  claudecode: { version: CLAUDE_CODE_VERSION, executable: ["claude"], npm: "@anthropic-ai/claude-code", entry: CLAUDE_CODE_ENTRY },
  codebuddy: { version: CODEBUDDY_VERSION, executable: ["codebuddy"], npm: "@tencent-ai/codebuddy-code", entry: CODEBUDDY_ENTRY },
  opencode: { version: nativeCodeVersions.opencode, executable: ["opencode"], npm: "opencode-ai", entry: "node_modules/opencode-ai/bin/opencode.exe",
    checkout: ["package.json", "bun.lock", "packages/opencode/script/build.ts", "packages/opencode/src/index.ts"],
    systemPackages: ["git", "unzip", "ca-certificates"] },
  qwencode: { version: nativeCodeVersions.qwencode, executable: ["qwen"], npm: "@qwen-code/qwen-code", entry: "node_modules/@qwen-code/qwen-code/cli-entry.js",
    checkout: ["package.json", "packages/cli/package.json"], systemPackages: ["git"] },
  kimicode: { version: nativeCodeVersions.kimicode, executable: ["kimi", "kimi-code"], npm: "@moonshot-ai/kimi-code", entry: "node_modules/@moonshot-ai/kimi-code/dist/main.mjs" },
  minimaxcode: { version: nativeCodeVersions.minimaxcode, executable: ["mcode", "mmc", "minimax-code"], npm: "@minimax-ai/code", entry: "node_modules/@minimax-ai/code/cli.js" },
  zcode: { executable: ["zcode"], entry: ZCODE_ENTRY, checkout: ["pnpm-workspace.yaml", "pnpm-lock.yaml", "apps/zcode-cli/packages/cli/package.json"] },
  trae: { version: TRAE_VERSION, executable: ["traecli", "trae"] },
} satisfies Record<string, Recipe>;

export type NativeSolverName = keyof typeof recipes;
type Detected =
  | { kind: "checkout"; root: string; version?: string }
  | { kind: "package"; root: string; entry: string; version?: string; platform?: string; native?: boolean; codexPlatform?: { name: string; root: string } }
  | { kind: "package-archive"; file: string; version: string }
  | { kind: "binary"; root: string; entry: string; platform: string; resources?: true };

async function pinnedVersion(name: NativeSolverName, signal: AbortSignal) {
  const recipe: Recipe = recipes[name];
  return recipe.version ?? (await readZCodeSourceLock(signal)).cliVersion;
}

async function official(name: NativeSolverName, version: string, signal: AbortSignal) {
  exactNpmVersion(version, name);
  const pinned = await pinnedVersion(name, signal);
  const recipe: Recipe = recipes[name];
  if (version !== pinned && !recipe.npm)
    throw unavailable(name, `no verified release mapping for ${version}; use runtime.path with a compatible checkout or release artifact`);
  return version === pinned;
}

export async function nativeRuntimeInput(name: NativeSolverName, source: RuntimeSource | undefined,
  directory: string, signal: AbortSignal): Promise<SolverRuntimeInput | undefined> {
  if (!source || "version" in source) return undefined;
  const found = await discoverNativeSolver(name, source, directory, process.env, "docker");
  if (found.kind === "package-archive") {
    const entry = `runtime/${basename(found.file)}`;
    return { entry, files: [{ source: found.file, target: entry }] };
  }
  const path = found.kind === "binary" ? join(found.root, found.entry) : found.root;
  if (found.kind !== "binary") return { entry: "runtime", files: await selectedTree(found, "runtime", signal) };
  const entry = `runtime/${found.entry}`;
  const files = [{ source: path, target: entry }];
  if (found.resources) files.push(...await traeCompanions(dirname(path), found.entry.includes("/") ? "runtime/bin" : "runtime", signal));
  return { entry: found.entry.includes("/") ? "runtime" : entry, files };
}

async function selectedTree(found: Exclude<Detected, { kind: "binary" | "package-archive" }>, target: string, signal: AbortSignal) {
  const files = await runtimeSourceFiles(found.root, target, signal, found.kind);
  if (found.kind === "package" && found.codexPlatform)
    files.push(...await runtimeSourceFiles(found.codexPlatform.root, `${target}/node_modules/${found.codexPlatform.name}`, signal, "package"));
  return files;
}

async function codexPlatformPackage(root: string, manifest: Record<string, unknown>, environment: string, target?: ContainerPlatform) {
  const optional = manifest.optionalDependencies;
  if (!optional || typeof optional !== "object") return undefined;
  const names = Object.keys(optional).filter(name => /^@openai\/codex-(?:linux|win32|darwin)-(?:arm64|x64)$/u.test(name));
  if (!names.length) return undefined;
  let incompatibility: unknown;
  for (const name of names) {
    for (const path of [join(root, "node_modules", name), join(dirname(root), basename(name))]) {
      if (!(await fileInfo(path))) continue;
      const actual = await realpath(path);
      const vendor = join(actual, "vendor");
      if (!(await fileInfo(vendor))?.isDirectory()) continue;
      for (const triple of await readdir(vendor)) {
        const executable = join(vendor, triple, "bin", name.includes("-win32-") ? "codex.exe" : "codex");
        if (!(await fileInfo(executable))?.isFile()) continue;
        const platform = await binaryPlatform(executable);
        if (platform) {
          try { assertBinaryPlatform("codex", platform, environment, target); }
          catch (error) { incompatibility ??= error; continue; }
          return { platform, codexPlatform: { name, root: actual } };
        }
      }
    }
  }
  throw incompatibility ?? unavailable("codex", "the npm wrapper has no installed platform package; supply the actual CLI installation or a compatible binary");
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

async function traeCompanions(directory: string, prefix: string, signal: AbortSignal) {
  const files: RuntimeInstallation["files"] = [];
  for (const companion of ["traecli-resources", "traex-code-mode-host", "traex-code-mode-host.exe"]) {
    const target = `${prefix}/${companion}`;
    const source = join(directory, companion);
    const info = await fileInfo(source);
    if (info?.isDirectory()) files.push(...await runtimeSourceFiles(source, target, signal, "package"));
    else if (info?.isFile()) files.push({ source, target });
  }
  return files;
}

async function detectZCodeArtifact(root: string): Promise<Detected> {
  if (!(await fileInfo(join(root, "provider/zcode-builtin.json")))?.isFile())
    throw unavailable("zcode", "built CLI is missing provider/zcode-builtin.json; supply the complete dist directory or source checkout");
  return { kind: "package", root, entry: "zcode.cjs" };
}

async function detect(name: NativeSolverName, path: string, environment: string, target?: ContainerPlatform): Promise<Detected> {
  const recipe: Recipe = recipes[name];
  const root = await realpath(path).catch((cause: unknown) => {
    throw new Error(`${name}: runtime path is not readable: ${path}`, { cause });
  });
  const info = await fileInfo(root);
  if (info?.isDirectory()) {
    if (recipe.checkout && (await Promise.all(recipe.checkout.map(mark => fileInfo(join(root, mark))))).every(mark => mark?.isFile()) &&
      (name !== "qwencode" || (await fileInfo(join(root, "pnpm-lock.yaml")))?.isFile() || (await fileInfo(join(root, "package-lock.json")))?.isFile())) {
      const project = name === "zcode" ? join(root, "apps/zcode-cli/packages/cli")
        : name === "opencode" ? join(root, "packages/opencode") : root;
      const version = (await readPackage(project))?.version;
      return { kind: "checkout", root, ...(typeof version === "string" && name !== "opencode" ? { version } : {}) };
    }
    const manifest = await readPackage(root);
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
        if (!platform && !/\.(?:[cm]?js)$/iu.test(entry) && !(name === "codebuddy" && entry === "bin/codebuddy")) continue;
        if (platform) assertBinaryPlatform(name, platform, environment, target);
        const vendor = name === "codex" && !platform ? await codexPlatformPackage(root, manifest, environment, target) : undefined;
        if (name === "opencode" && !platform)
          throw unavailable(name, "the OpenCode package has no installed native binary; supply a compatible binary or checkout");
        return { kind: "package", root, entry: entry.replace(/^\.\//u, ""),
          ...(platform === undefined ? {} : { platform, native: true }), ...vendor,
          ...(typeof manifest.version === "string" ? { version: manifest.version } : {}) };
      }
    }
    if (name === "zcode" && (await fileInfo(join(root, "zcode.cjs")))?.isFile())
      return detectZCodeArtifact(root);
    for (const executable of recipe.executable) {
      for (const relative of [executable, executable + ".exe", "bin/" + executable, "bin/" + executable + ".exe"]) {
        if ((await fileInfo(join(root, relative)))?.isFile()) {
          const platform = await binaryPlatform(join(root, relative));
          if (!platform) continue;
          assertBinaryPlatform(name, platform, environment, target);
          return { kind: "binary", root, entry: relative, platform, ...(name === "trae" ? { resources: true } : {}) };
        }
      }
    }
  } else if (info?.isFile()) {
    if (name === "zcode" && basename(root) === "zcode.cjs") return detectZCodeArtifact(dirname(root));
    if (recipe.npm && root.toLowerCase().endsWith(".tgz")) {
      const version = await npmArchiveVersion(root, recipe.npm);
      if (version) return { kind: "package-archive", file: root, version };
    }
    const platform = await binaryPlatform(root);
    if (platform) {
      assertBinaryPlatform(name, platform, environment, target);
      return { kind: "binary", root: dirname(root), entry: basename(root), platform, ...(name === "trae" ? { resources: true } : {}) };
    }
  }
  throw unavailable(name, "runtime layout could not be recognized; pass a supported checkout, installed package directory or compatible native executable");
}

export async function discoverNativeSolver(name: NativeSolverName, source: Exclude<RuntimeSource, { version: string }>,
  directory: string, env: NodeJS.ProcessEnv, environment: string, target?: ContainerPlatform): Promise<Detected> {
  if ("path" in source) return detect(name, resolve(directory, source.path), environment, target);
  const recipe: Recipe = recipes[name];
  const [entry] = await pathEntries(recipe.executable, env);
  if (!entry) throw unavailable(name, `no local installation found on PATH (${recipe.executable.join(", ")}); set runtime.path explicitly`);
  if (recipe.npm) {
    const root = await packageRoot(entry, recipe.npm);
    if (root) return detect(name, root, environment, target);
  }
  return detect(name, entry, environment, target);
}

export function inspectionPlatform(experiment: ExperimentCommandContext["experiment"]): ContainerPlatform | undefined {
  const platform = experiment.environment.config.platform;
  return experiment.environment.name === "docker" && (platform === "linux/amd64" || platform === "linux/arm64") ? platform : undefined;
}

export async function inspectNativeSolver(name: NativeSolverName, source: RuntimeSource | undefined,
  context: ExperimentCommandContext & { environment: NodeJS.ProcessEnv; signal: AbortSignal }): Promise<SolverRuntimeInspection> {
  const selection = source === undefined ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
  try {
    if (source === undefined || "version" in source) {
      const version = source?.version ?? await pinnedVersion(name, context.signal);
      if (source) await official(name, version, context.signal);
      if (name === "trae" && inspectionPlatform(context.experiment) === "linux/arm64")
        throw unavailable(name, "the verified release only provides a Linux amd64 artifact");
      return { harness: name, source: selection, kind: "managed", status: "recognized", version };
    }
    const found = await discoverNativeSolver(name, source, context.directory, context.environment, context.experiment.environment.name,
      inspectionPlatform(context.experiment));
    return { harness: name, source: selection, kind: found.kind === "package-archive" ? "package" : found.kind, status: "recognized",
      ...("version" in found && found.version ? { version: found.version } : {}),
      ...("platform" in found && found.platform ? { artifactPlatform: found.platform } : {}) };
  } catch (error) {
    context.signal.throwIfAborted();
    return { harness: name, source: selection, kind: "unknown", status: "unavailable",
      diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

const installer = "runtimes/shared/assets/native-source-install.mjs";
const npmFlags = ["--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];

function npmCommand(args: string[]) {
  return { executable: "npm", args };
}

export function selectNativeRuntime(name: NativeSolverName, solver: Solver, source: RuntimeSource,
  runtime: PluginFactoryContext, config: Record<string, unknown>) {
  const base = solver.runtimeInstallation?.bind(solver);
  const baseProvenance = solver.provenance?.bind(solver);
  if (!base) throw new TypeError("Native Solver has no default installation");
  let stage: string | undefined;
  let selected: Promise<{ installation: RuntimeInstallation; identity?: string; sourceIdentity?: string; version?: string }> | undefined;

  async function prepare(signal: AbortSignal) {
    const defaultInstallation = await base!(signal);
    const recipe: Recipe = recipes[name];
    if ("version" in source && await official(name, source.version, signal))
      return { installation: defaultInstallation, version: source.version };
    if (name === "codebuddy" || name === "kimicode" || name === "minimaxcode") {
      const affected = name === "codebuddy" ? ["skills"] : name === "kimicode" ? ["skills", "mcp"] : ["mcp", "maxTurns"];
      if (affected.some(field => config[field] !== undefined && config[field] !== "default"))
        throw unavailable(name, "the selected tool policy requires a version-specific patch; omit these options or select the pinned runtime");
    }
    stage = await mkdtemp(join(tmpdir(), `evaluator-${name}-source-`));
    const files = defaultInstallation.files.filter(file => !["package.json", "package-lock.json", "capability-patch.json",
      "apply-capability-patch.mjs", "source-lock.json", "release-lock.json", "install.mjs"].includes(file.target));
    files.push({ source: fileURLToPath(new URL("./assets/native-source-install.mjs", import.meta.url)), target: installer });
    const sourceStart = files.length;
    let plan: Record<string, unknown>;
    let version: string | undefined;
    const commands: RuntimeInstallation["commands"] = [];
    let dockerPackages: readonly string[] | undefined;
    let platform: string | undefined;
    if ("version" in source) {
      version = source.version;
      const npm = recipe.npm!;
      await writeFile(join(stage, "package.json"), JSON.stringify({
        name: `arsi-evaluator-${name}-selected`, private: true, dependencies: { [npm]: version },
      }));
      await runRuntimeCommand(npmCommand(["install", "--package-lock-only", "--prefer-offline", ...npmFlags]), stage, signal, runtime.network);
      for (const target of ["package.json", "package-lock.json"]) files.push({ source: join(stage, target), target });
      commands.push(npmCommand(["ci", ...npmFlags]));
      plan = { name, kind: "official", npm, entry: recipe.entry, version };
    } else {
      const snapshot = runtime.solverRuntimeBinding?.path;
      const selected = snapshot !== undefined ? { path: snapshot } : "path" in source ? { path: runtime.resolvePath(source.path) } : source;
      const found = await discoverNativeSolver(name, selected,
        runtime.configDirectory, process.env, runtime.environmentName ?? "local");
      version = "version" in found ? found.version : undefined;
      platform = "platform" in found ? found.platform : undefined;
      if (found.kind === "package-archive") {
        const target = `candidate/${basename(found.file)}`;
        files.push({ source: found.file, target });
        commands.push(npmCommand(["install", "./" + target, ...npmFlags]));
        plan = { name, kind: "official", npm: recipe.npm, entry: recipe.entry, version };
      } else if (found.kind === "binary") {
        files.push({ source: join(found.root, found.entry), target: `candidate/${found.entry}` });
        if (found.resources) {
          const directory = dirname(found.entry).replaceAll("\\", "/");
          files.push(...await traeCompanions(join(found.root, directory), `candidate${directory === "." ? "" : "/" + directory}`, signal));
        }
        plan = { name, kind: found.kind, entry: `candidate/${found.entry}`, native: true };
      } else {
        files.push(...await selectedTree(found, found.kind === "checkout" ? "source" : "candidate", signal));
        plan = { name, kind: found.kind, ...("entry" in found ? { entry: `candidate/${found.entry}` } : {}),
          ...(found.kind === "package" ? { npm: recipe.npm, native: found.native ?? false, bundledPlatform: found.codexPlatform !== undefined } : {}), version };
        if (found.kind === "checkout") dockerPackages = recipe.systemPackages;
      }
    }
    const sourceTargets = files.slice(sourceStart).map(file => file.target);
    const planPath = join(stage, "selection.json");
    await writeFile(planPath, JSON.stringify(plan));
    files.push({ source: planPath, target: "selection.json" });
    commands.push({ executable: "node", args: [installer, "prepare"] });
    const installation: RuntimeInstallation = {
      id: `${name}:selected`, cacheName: name, files, commands,
      probes: [{ executable: "node", args: [installer, "probe"] }],
      ...(platform?.startsWith("linux/") && runtime.environmentName === "docker" ? { dockerPlatform: platform as ContainerPlatform } : {}),
      ...(dockerPackages !== undefined ? { dockerPackages: [...dockerPackages] } : {}),
    };
    const inventory = await runtimeInventory(installation, "source", signal);
    const snapshot = join(stage, "snapshot");
    await copyRuntimeInventory(inventory, snapshot, signal);
    installation.files = inventory.files.map(file => ({ source: join(snapshot, file.target), target: file.target }));
    return { installation, identity: inventory.identity, sourceIdentity: runtimeSourceIdentity(inventory, sourceTargets, version),
      ...(version === undefined ? {} : { version }) };
  }

  function selection(signal: AbortSignal) {
    selected ??= prepare(signal).catch(async error => {
      if (stage !== undefined) await rm(stage, { recursive: true, force: true });
      stage = undefined;
      selected = undefined;
      throw error;
    });
    return selected;
  }
  solver.runtimeInstallation = async signal => (await selection(signal)).installation;
  solver.provenance = async signal => {
    const original = await baseProvenance?.(signal) ?? {};
    const resolved = await selection(signal);
    if (resolved.identity === undefined || resolved.sourceIdentity === undefined) return original;
    const { capabilityPatchSha256: _patch, harnessVersion: _harnessVersion, codexVersion: _codex, claudeCodeVersion: _claude,
      codebuddyVersion: _codebuddy, zcodeVersion: _zcode, zcodeCommit: _commit, traeVersion: _trae, ...runtimeProvenance } = original;
    return { ...runtimeProvenance, runtimeContent: resolved.identity, runtimeSourceContent: resolved.sourceIdentity,
      ...(resolved.version ? { harnessVersion: resolved.version } : {}) };
  };
  return async () => {
    await selected?.catch(() => undefined);
    if (stage !== undefined) await rm(stage, { recursive: true, force: true });
  };
}

export function splitRuntimeConfig(value: unknown, name: string) {
  const { runtime, ...config } = expectRecord(value, name + " config");
  return { runtime, config };
}
