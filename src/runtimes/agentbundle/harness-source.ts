import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { copyRuntimeInventory, runtimeInventory } from "../../infrastructure/runtime-installation/install.js";
import { DEEPAGENTS_VERSION, deepagentsDockerRuntimeInstallation, deepagentsRuntimeInstallation } from "../deepagents/runtime.js";
import { selectLocalDsh } from "../dsh/local-runtime.js";
import { DSH_VERSION, dshRuntimeInstallation, describeDshBundleRuntime } from "../dsh/runtime.js";
import { HERMES_VERSION, hermesRuntimeInstallation } from "../hermes/runtime.js";
import { JIUWENSWARM_DOCKER_SOURCE_TARGET, JIUWENSWARM_VERSION, jiuwenswarmDependencyWheels, jiuwenswarmDockerRuntimeInstallation, jiuwenswarmRuntimeInstallation, resolveJiuwenswarmCommand } from "../jiuwenswarm/runtime.js";
import { inspectPiSdk, piRuntimeInput } from "../pi/sdk-source.js";
import { PI_VERSION } from "../pi/agentbundle-runtime.js";
import { exactNpmVersion, fileInfo, packageRoot, pathEntries, readPackage, runtimeSourceFiles, unavailable, type RuntimeSource } from "../shared/runtime-source.js";
import { assertHarnessVersionCompatible, verifyBundleCandidate } from "./sdk.js";

const versions: Record<string, string> = { dsh: DSH_VERSION, deepagents: DEEPAGENTS_VERSION, hermes: HERMES_VERSION,
  jiuwenswarm: JIUWENSWARM_VERSION, pi: PI_VERSION };

type Candidate = { kind: "checkout" | "package"; version: string; path: string };

async function readProject(path: string) {
  const manifest = join(path, "pyproject.toml");
  if (!(await fileInfo(manifest))?.isFile()) return undefined;
  const { project } = parse(await readFile(manifest, "utf8"));
  if (!project || typeof project !== "object" || Array.isArray(project)) return undefined;
  const name = "name" in project ? project.name : undefined;
  const version = "version" in project ? project.version : undefined;
  if (typeof name === "string" && typeof version === "string") return { name, version };
}

async function detectCheckout(name: string, path: string): Promise<Candidate | undefined> {
  const root = await realpath(path);
  if (name === "dsh") {
    const manifest = await readPackage(root);
    if (manifest?.name === "@deepseek-ai/dsh" && typeof manifest.version === "string" && (await fileInfo(join(root, "lib/bin.js")))?.isFile())
      return { kind: "package", version: manifest.version, path: root };
    if (!(await fileInfo(join(root, "pnpm-lock.yaml")))?.isFile()) return undefined;
    const workspace = await readPackage(join(root, "apps/cli"));
    if (workspace?.name === "@deepseek-ai/dsh" && typeof workspace.version === "string")
      return { kind: "checkout", version: workspace.version, path: root };
    return undefined;
  }
  if (name === "deepagents" && (await fileInfo(root))?.isFile()) {
    const version = /^deepagents-([0-9][A-Za-z0-9.+!]*)-py\d+(?:\.py\d+)*-none-any\.whl$/u.exec(basename(root))?.[1];
    if (version) return { kind: "package", version, path: root };
    return undefined;
  }
  const project = name === "deepagents" && !(await readProject(root))
    ? join(root, "libs/deepagents") : root;
  const python = await readProject(project);
  if (!python) return undefined;
  if (name === "hermes" && python.name === "hermes-agent" && (await fileInfo(join(root, "setup-hermes.sh")))?.isFile() &&
      (await fileInfo(join(root, "scripts/run-in-hermes-env")))?.isFile()) {
    // Hermes uses 0.0.0 in its build metadata and records release versions in its install stamp.
    const stamp = join(root, "install-stamp.json");
    if ((await fileInfo(stamp))?.isFile()) {
      const metadata: unknown = JSON.parse(await readFile(stamp, "utf8"));
      if (metadata && typeof metadata === "object" && "baseVersion" in metadata && typeof metadata.baseVersion === "string")
        return { kind: "checkout", version: exactNpmVersion(metadata.baseVersion, name), path: root };
    }
    if (python.version === "0.0.0")
      throw unavailable(name, "the checkout has no release version in install-stamp.json; supply a stamped release checkout");
    return { kind: "checkout", version: python.version, path: root };
  }
  if (name === "deepagents" && python.name === "deepagents" ||
    name === "jiuwenswarm" && ["jiuwenswarm", "workswarm"].includes(python.name) &&
      (await fileInfo(join(root, "jiuwenswarm/channels/process_cli/main.py")))?.isFile()) {
    return { kind: "checkout", version: python.version, path: project };
  }
}

export async function discoverBundleHarness(name: string, source: Exclude<RuntimeSource, { version: string }>,
  directory: string, env: NodeJS.ProcessEnv): Promise<Candidate> {
  const detected = async (path: string) => {
    if (await fileInfo(path)) return detectCheckout(name, path);
  };
  if ("path" in source) {
    const found = await detected(resolve(directory, source.path));
    if (!found) throw unavailable(name, "runtime.path does not point to a supported source checkout or installable package");
    return found;
  }
  const explicit = env[{ dsh: "DSH_CHECKOUT", deepagents: "DEEPAGENTS_CHECKOUT", hermes: "HERMES_CHECKOUT",
    jiuwenswarm: "JIUWENSWARM_CHECKOUT" }[name] ?? ""];
  if (explicit && (name !== "dsh" || env.DSH_BIN === undefined)) {
    const found = await detected(explicit);
    if (found) return found;
    throw unavailable(name, "the configured local checkout has an unsupported layout");
  }
  if (name === "dsh") {
    const entry = await selectLocalDsh(env);
    const root = await packageRoot(entry.entry, "@deepseek-ai/dsh");
    const found = root && await detected(root);
    if (found) return found;
  }
  if (name === "deepagents") {
    for (const environment of [env.VIRTUAL_ENV, env.CONDA_PREFIX]) {
      if (!environment) continue;
      const library = join(environment, "lib");
      const interpreters = (await fileInfo(library))?.isDirectory() ? await readdir(library) : [];
      const sites = [join(environment, "Lib/site-packages"), ...interpreters.filter(item => /^python3\.\d+$/u.test(item))
        .map(item => join(library, item, "site-packages"))];
      for (const site of sites) {
        if (!(await fileInfo(site))?.isDirectory()) continue;
        for (const item of await readdir(site)) {
          const metadata = join(site, item, "direct_url.json");
          if (!/^deepagents-.*\.dist-info$/u.test(item) || !(await fileInfo(metadata))?.isFile()) continue;
          const { url, dir_info: directory } = JSON.parse(await readFile(metadata, "utf8"));
          if (typeof url === "string" && url.startsWith("file:") && directory?.editable === true) {
            const found = await detected(fileURLToPath(url));
            if (found) return found;
          }
        }
      }
    }
  }
  if (name === "hermes" || name === "jiuwenswarm") {
    const entries = await pathEntries([name === "hermes" ? "hermes" : "jiuwenswarm-process"], env);
    for (const entry of entries) {
      let path = dirname(await realpath(entry));
      for (let depth = 0; depth < 5 && path !== dirname(path); depth++, path = dirname(path)) {
        const found = await detected(path);
        if (found) return found;
      }
    }
  }
  throw unavailable(name, "no portable local installation was found; use runtime.path with the Harness checkout or a supported package");
}

function validateVersion(name: string, version: string) {
  exactNpmVersion(version, name);
  if (name === "jiuwenswarm" && version !== JIUWENSWARM_VERSION)
    throw unavailable(name, "no verified release with jiuwenswarm-process; use runtime.path with a checkout providing the headless CLI");
}

export async function bundleRuntimeInput(bundle: string, source: RuntimeSource | undefined, directory: string,
  signal: AbortSignal): Promise<SolverRuntimeInput | undefined> {
  if (!source || "version" in source) return undefined;
  const { harness } = await verifyBundleCandidate(resolve(directory, bundle));
  if (harness.name === "pi") return piRuntimeInput(source, directory, signal);
  const found = await discoverBundleHarness(harness.name, source, directory, process.env);
  assertHarnessVersionCompatible(found.version, harness.versionRange);
  if ((await fileInfo(found.path))?.isFile()) {
    const entry = `runtime/${basename(found.path)}`;
    return { entry, files: [{ source: found.path, target: entry }] };
  }
  const files = await runtimeSourceFiles(found.path, "runtime", signal, found.kind);
  if (harness.name === "jiuwenswarm") {
    files.push(...(await jiuwenswarmDependencyWheels(found.path)).map(file => ({
      source: file.source, target: `runtime/.evaluator-jiuwen-wheels/${basename(file.source)}`,
    })));
  }
  return { entry: "runtime", files };
}

export async function inspectBundleHarness(bundle: string, source: RuntimeSource | undefined, directory: string,
  env: NodeJS.ProcessEnv, environment: string, signal: AbortSignal): Promise<SolverRuntimeInspection> {
  const selection = !source ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
  let name: string | undefined;
  try {
    signal.throwIfAborted();
    const { harness } = await verifyBundleCandidate(bundle);
    name = harness.name;
    if (name === "pi") {
      assertHarnessVersionCompatible(PI_VERSION, harness.versionRange);
      return inspectPiSdk(source, directory, env);
    }
    if (name === "dify") {
      if (source) throw unavailable(name, "configure the remote workflow through agentbundle.dify");
      return { harness: name, source: "default", kind: "remote", status: "recognized" };
    }
    if (source === undefined && name !== "dsh") {
      const version = versions[name];
      if (version === undefined) throw unavailable(name, "unsupported Bundle Harness");
      assertHarnessVersionCompatible(version, harness.versionRange);
      return { harness: name, source: "default", kind: "managed", version, status: "recognized" };
    }
    if (source === undefined && environment === "docker") {
      const pinned = (() => {
        try { assertHarnessVersionCompatible(DSH_VERSION, harness.versionRange); return DSH_VERSION; }
        catch { return undefined; }
      })();
      return { harness: name, source: "default", kind: "managed", status: "recognized",
        ...(pinned ? { version: pinned } : { diagnostic: "A release matching the Bundle range will be selected during preparation" }) };
    }
    if (source && "version" in source) {
      validateVersion(name, source.version);
      assertHarnessVersionCompatible(source.version, harness.versionRange);
      return { harness: name, source: selection, kind: "managed", version: source.version, status: "recognized" };
    }
    const found = await discoverBundleHarness(name, source ?? { source: "local" }, directory, env);
    assertHarnessVersionCompatible(found.version, harness.versionRange);
    return { harness: name, source: selection, kind: found.kind, version: found.version, status: "recognized" };
  } catch (error) {
    signal.throwIfAborted();
    return { ...(name ? { harness: name } : {}), source: selection, kind: "unknown", status: "unavailable",
      diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export class BundleHarnessSelection {
  private stage?: string;
  private dsh?: Awaited<ReturnType<typeof describeDshBundleRuntime>>;
  private pending?: ReturnType<BundleHarnessSelection["prepare"]>;

  constructor(private readonly source: RuntimeSource, private readonly directory: string,
    private readonly environment: string, private readonly network?: NetworkAccess) {}

  get(harness: { name: string; versionRange: string }, bundle: string, signal: AbortSignal) {
    return this.pending ??= this.prepare(harness, bundle, signal);
  }

  private async prepare({ name, versionRange }: { name: string; versionRange: string }, bundle: string, signal: AbortSignal): Promise<{
    installation: RuntimeInstallation; version: string; identity: string; dshEntry?: string; deepagentsTarget?: string; jiuwenswarmCommand?: string;
  }> {
    signal.throwIfAborted();
    if (name === "dify") throw unavailable(name, "configure the remote workflow through agentbundle.dify");
    const selectedVersion = "version" in this.source ? this.source.version : undefined;
    if (selectedVersion) validateVersion(name, selectedVersion);
    const candidate = "version" in this.source ? undefined : await discoverBundleHarness(name, this.source, this.directory, process.env);
    const version = exactNpmVersion(selectedVersion ?? candidate!.version, name);
    assertHarnessVersionCompatible(version, versionRange);
    const docker = this.environment === "docker";
    const stage = this.stage = await mkdtemp(join(tmpdir(), `evaluator-${name}-selection-`));
    const extra: { dshEntry?: string; deepagentsTarget?: string; jiuwenswarmCommand?: string } = {};
    let installation: RuntimeInstallation;
    switch (name) {
      case "dsh": {
        if (!candidate) {
          this.dsh = await describeDshBundleRuntime("docker", signal, versionRange, undefined, this.network, version);
          installation = this.dsh.installation;
          break;
        }
        const defaults = await dshRuntimeInstallation(signal);
        const files = defaults.files.filter(file => !["package.json", "package-lock.json"].includes(file.target));
        const root = "dsh-candidate";
        files.push(...await runtimeSourceFiles(candidate.path, root, signal, candidate.kind));
        const commands: RuntimeInstallation["commands"] = [];
        if (candidate.kind === "checkout") {
          const manifest = await readPackage(candidate.path);
          const tool = /^pnpm@(\d+\.\d+\.\d+)/u.exec(String(manifest?.packageManager))?.[1];
          if (!tool) throw unavailable(name, "DSH checkout must declare a pinned pnpm version");
          const command = ["exec", "--yes", "--package=pnpm@" + tool, "--", "pnpm"];
          commands.push({ executable: "npm", args: [...command, "install", "--frozen-lockfile"], cwd: root },
            { executable: "npm", args: [...command, "run", "build"], cwd: root });
          extra.dshEntry = `${root}/apps/cli/lib/bin.js`;
        } else {
          commands.push({ executable: "npm", args: ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: root });
          extra.dshEntry = `${root}/lib/bin.js`;
        }
        installation = { ...defaults, files, commands, probes: [...defaults.probes.slice(1),
          { executable: "node", args: [extra.dshEntry, "--version"] }] };
        break;
      }
      case "deepagents": {
        const constraints = join(stage, "constraints.txt");
        await writeFile(constraints, `deepagents==${version}\n`);
        const target = candidate?.kind === "package" ? `deepagents-candidate/${basename(candidate.path)}` : "deepagents-candidate";
        const files = !candidate ? [] : candidate.kind === "package" ? [{ source: candidate.path, target }]
          : await runtimeSourceFiles(candidate.path, target, signal);
        if (candidate) extra.deepagentsTarget = target;
        const options = { version, constraints, files, ...(candidate ? { target } : {}) };
        installation = docker ? await deepagentsDockerRuntimeInstallation(bundle, signal, options)
          : await deepagentsRuntimeInstallation(signal, options);
        break;
      }
      case "hermes":
        installation = await hermesRuntimeInstallation(signal, this.network, docker, { version,
          ...(candidate ? { files: await runtimeSourceFiles(candidate.path, "hermes-agent", signal) } : {}) });
        break;
      case "jiuwenswarm": {
        if (!candidate) installation = docker ? await jiuwenswarmDockerRuntimeInstallation(bundle, signal) : await jiuwenswarmRuntimeInstallation(signal);
        else if (docker) {
          const files = (await runtimeSourceFiles(candidate.path, JIUWENSWARM_DOCKER_SOURCE_TARGET, signal))
            .filter(file => /^(?:pyproject\.toml|MANIFEST\.in|LICENSE|OPEN_SOURCE_SOFTWARE_NOTICE\.md|jiuwenswarm\/|jiuwenbox\/)/u
              .test(file.target.slice(JIUWENSWARM_DOCKER_SOURCE_TARGET.length + 1)));
          installation = await jiuwenswarmDockerRuntimeInstallation(bundle, signal, { checkout: candidate.path, files, version });
        } else {
          const command = await resolveJiuwenswarmCommand({ JIUWENSWARM_CHECKOUT: candidate.path });
          if (!command) throw unavailable(name, "the checkout has no prepared local jiuwenswarm-process; run uv sync in the checkout or use Docker");
          extra.jiuwenswarmCommand = command.command;
          const base = await jiuwenswarmRuntimeInstallation(signal);
          installation = { ...base, files: [...base.files, ...await runtimeSourceFiles(candidate.path, "jiuwenswarm-candidate", signal)] };
        }
        break;
      }
      default:
        throw unavailable(name, "unsupported Bundle Harness");
    }
    const inventory = await runtimeInventory(installation, "source", signal);
    const snapshot = join(stage, "snapshot");
    await copyRuntimeInventory(inventory, snapshot, signal);
    return { ...extra, version, identity: inventory.identity, installation: { ...installation,
      id: `${name}:${inventory.identity}`,
      files: inventory.files.map(file => ({ source: join(snapshot, file.target), target: file.target })) } };
  }

  async dispose() {
    await this.pending?.catch(() => undefined);
    await Promise.all([this.stage, this.dsh?.directory].map(path => path === undefined ? undefined : rm(path, { recursive: true, force: true })));
  }
}
