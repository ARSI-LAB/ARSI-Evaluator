import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import { copyRuntimeInventory, runtimeInventory, runtimeSourceIdentity, runRuntimeCommand } from "../../infrastructure/runtime-installation/install.js";
import { exactNpmVersion, fileInfo, packageRoot, pathEntries, readPackage, runtimeSourceFiles, unavailable, type RuntimeSource } from "../shared/runtime-source.js";

const sdk = "@earendil-works/pi-coding-agent";

async function identify(source: RuntimeSource | undefined, directory: string, env: NodeJS.ProcessEnv) {
  if (source === undefined) {
    const installation = dirname(dirname(fileURLToPath(import.meta.resolve(sdk))));
    return { version: exactNpmVersion(String((await readPackage(installation))?.version), "Pi") };
  }
  if ("version" in source) return { version: exactNpmVersion(source.version, "Pi") };
  let root: string | undefined;
  if ("path" in source) root = await realpath(resolve(directory, source.path));
  else {
    for (const entry of await pathEntries(["pi"], env)) {
      root = await packageRoot(entry, sdk);
      if (root) break;
    }
  }
  const manifest = root === undefined ? undefined : await readPackage(root);
  if (!root || manifest?.name !== sdk)
    throw unavailable("Pi", `supply a built ${sdk} package or expose its pi entry on PATH`);
  const exports = manifest.exports;
  const mainExport = exports && typeof exports === "object" && "." in exports ? exports["."] : exports;
  const entry = typeof mainExport === "string" ? mainExport
    : mainExport && typeof mainExport === "object" && "import" in mainExport ? mainExport.import : manifest.main;
  if (typeof entry !== "string" || /^[\\/]|:/u.test(entry) || entry.split(/[\\/]/u).includes("..") ||
      !(await fileInfo(join(root, entry)))?.isFile())
    throw unavailable("Pi", "the selected SDK is missing its built JavaScript entry");
  return { root, version: exactNpmVersion(String(manifest.version), "Pi") };
}

export async function inspectPiSdk(source: RuntimeSource | undefined, directory: string, env: NodeJS.ProcessEnv): Promise<SolverRuntimeInspection> {
  const selection = !source ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
  try {
    const detected = await identify(source, directory, env);
    return { harness: "pi", source: selection, kind: "root" in detected ? "package" : "managed", status: "recognized", version: detected.version };
  } catch (error) {
    return { harness: "pi", source: selection, kind: "unknown", status: "unavailable",
      diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export async function piRuntimeInput(source: RuntimeSource | undefined, directory: string, signal: AbortSignal): Promise<SolverRuntimeInput | undefined> {
  if (!source || "version" in source) return undefined;
  const selected = await identify(source, directory, process.env);
  if (selected.root === undefined) throw unavailable("Pi", "selected package is missing");
  return { entry: "runtime", files: await runtimeSourceFiles(selected.root, "runtime", signal, "package") };
}

type LockedPackage = {
  version?: string;
  integrity?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

async function lockedSdkIdentity(lockPath: string, version: string, signal: AbortSignal): Promise<string> {
  const lock = JSON.parse(await readFile(lockPath, { encoding: "utf8", signal }));
  const packages: Record<string, LockedPackage> = lock.packages;
  const entryPath = `node_modules/${sdk}`;
  if (!packages?.[entryPath]) throw unavailable("Pi", "the SDK is missing from the runtime package lock");
  const pending = [entryPath];
  const reachable = new Set<string>();
  for (const path of pending) {
    const entry = packages[path];
    if (!entry || reachable.has(path)) continue;
    reachable.add(path);
    const dependencies = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(dependencies)) {
      // Match Node's lookup from a nested package up through enclosing node_modules directories.
      let parent = path;
      for (;;) {
        const target = parent ? `${parent}/node_modules/${name}` : `node_modules/${name}`;
        if (packages[target]) { pending.push(target); break; }
        if (!parent) break;
        parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/node_modules/")));
      }
    }
  }
  return fingerprintConfig({ version, packages: [...reachable].sort().map(path => ({
    path, version: packages[path]?.version ?? null, integrity: packages[path]?.integrity ?? null,
  })) });
}

export class PiSdkSelection {
  private directory?: string;
  private prepared?: ReturnType<PiSdkSelection["prepare"]>;

  constructor(private readonly source: RuntimeSource, private readonly configDirectory: string, private readonly network?: NetworkAccess) {}

  get(base: RuntimeInstallation, signal: AbortSignal) {
    return this.prepared ??= this.prepare(base, signal);
  }

  private async prepare(base: RuntimeInstallation, signal: AbortSignal) {
    const selected = await identify(this.source, this.configDirectory, process.env);
    const current = base.files.find(file => file.target === "package.json");
    if (!current) throw unavailable("Pi", "runtime package manifest is missing");
    const manifest = JSON.parse(await readFile(current.source, "utf8"));
    if ("version" in this.source && manifest.dependencies[sdk] === selected.version) {
      const lock = base.files.find(file => file.target === "package-lock.json");
      if (!lock) throw unavailable("Pi", "runtime package lock is missing");
      return { installation: base, version: selected.version, identity: base.id,
        sourceIdentity: await lockedSdkIdentity(lock.source, selected.version, signal) };
    }
    const stage = this.directory = await mkdtemp(join(tmpdir(), "evaluator-pi-sdk-"));
    const selectedFiles: RuntimeInstallation["files"] = [];
    if (selected.root !== undefined) {
      const assets = await runtimeSourceFiles(selected.root, "pi-sdk", signal, "package");
      const inventory = await runtimeInventory({ id: "pi-sdk", files: assets, commands: [], probes: [] }, "source", signal);
      await copyRuntimeInventory(inventory, stage, signal);
      selectedFiles.push(...assets.map(file => ({ source: join(stage, file.target), target: file.target })));
    }
    manifest.dependencies[sdk] = selected.root === undefined ? selected.version : "file:pi-sdk";
    manifest.arsiEvaluatorPiVersion = selected.version;
    await writeFile(join(stage, "package.json"), JSON.stringify(manifest));
    const flags = ["--omit=dev", "--ignore-scripts", "--install-links", "--no-audit", "--no-fund"];
    await runRuntimeCommand({ executable: "npm", args: ["install", "--package-lock-only", ...flags] }, stage, signal, this.network);
    const { localRoot: _localRoot, ...portable } = base;
    const installation: RuntimeInstallation = {
      ...portable,
      files: [...base.files.filter(file => !["package.json", "package-lock.json"].includes(file.target)), ...selectedFiles,
        ...["package.json", "package-lock.json"].map(target => ({ source: join(stage, target), target }))],
      commands: [{ executable: "npm", args: ["ci", ...flags] }, ...base.commands.slice(1)],
    };
    const inventory = await runtimeInventory(installation, "source", signal);
    const dependencyIdentity = await lockedSdkIdentity(join(stage, "package-lock.json"), selected.version, signal);
    const sourceIdentity = selected.root === undefined ? dependencyIdentity : fingerprintConfig({
      package: runtimeSourceIdentity(inventory, selectedFiles.map(file => file.target), selected.version),
      dependencies: dependencyIdentity,
    });
    return { installation: { ...installation, id: `pi-sdk:${inventory.identity}` }, version: selected.version,
      identity: inventory.identity, sourceIdentity };
  }

  async dispose(): Promise<void> {
    await this.prepared?.catch(() => undefined);
    if (this.directory !== undefined) await rm(this.directory, { recursive: true, force: true });
  }
}
