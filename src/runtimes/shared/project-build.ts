import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import type { RuntimeSource } from "./runtime-source.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  copyRuntimeInventory,
  runtimeInventory,
  runtimeSourceIdentity,
} from "../../infrastructure/runtime-installation/install.js";
import { recipeIdentity } from "./runtime-resolver.js";
import { assertHarnessVersionCompatible } from "./version-range.js";

export type Project = { kind: "checkout" | "package"; path: string; version: string; workspace?: string };
export type ProjectVersion = { compatibility: string; distribution?: string };
export type ProjectRequest = {
  source: RuntimeSource;
  directory: string;
  environment: string;
  network: NetworkAccess | undefined;
  frozen: string | undefined;
};

export type BuildContext = {
  name: string;
  version: string;
  stage: string;
  versionRange: string;
  candidate: Project | undefined;
  signal: AbortSignal;
  docker: boolean;
  projectBuild?: RuntimeInstallation["commands"];
  distributionVersion: string | undefined;
  resources: string | undefined;
  network: NetworkAccess | undefined;
  frozen: string | undefined;
  disposeWith: (directory: string | undefined) => void;
};

export type ProjectBuild<T extends object> = (context: BuildContext) => Promise<{
  installation: RuntimeInstallation;
  sourceFiles: RuntimeInstallation["files"];
  resourceTarget?: string;
  locked: boolean;
  buildsSource?: boolean;
  extra: T;
}>;

export type RuntimeSnapshot<T extends object> = T & {
  installation: RuntimeInstallation;
  version: string;
  distributionVersion?: string;
  identity: string;
  sourceIdentity: string;
  dependencyIdentity?: string;
  recipeIdentity: string;
  artifactMode?: "built-on-target" | "source-on-target";
  locked?: boolean;
};

export type ProjectBuilder<T extends object> = {
  name: string;
  resolve(source: RuntimeSource, directory: string, env: NodeJS.ProcessEnv): Promise<ProjectVersion & { candidate?: Project }>;
  build: ProjectBuild<T>;
};

/** Keep the immutable installation alive until the Solver releases its last attempt. */
export class ProjectSelection<T extends object> {
  private readonly cleanup: string[] = [];
  private pending?: Promise<RuntimeSnapshot<T>>;

  constructor(
    private readonly adapter: ProjectBuilder<T>,
    private readonly request: ProjectRequest,
  ) {}

  get(versionRange: string, resources: string | undefined, signal: AbortSignal) {
    return (this.pending ??= this.prepare(versionRange, resources, signal));
  }

  private async prepare(versionRange: string, resources: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const { name } = this.adapter;
    const { source, directory, frozen, network, environment } = this.request;
    const projectBuild = "build" in source ? source.build : undefined;
    const selected = frozen && !("version" in source)
      ? { path: frozen, ...(projectBuild ? { build: projectBuild } : {}) }
      : source;
    const { compatibility: version, distribution: distributionVersion, candidate } =
      await this.adapter.resolve(selected, directory, process.env);
    assertHarnessVersionCompatible(version, versionRange);
    const stage = await mkdtemp(join(tmpdir(), `evaluator-${name}-selection-`));
    this.cleanup.push(stage);
    const { installation, sourceFiles, extra, locked, buildsSource, resourceTarget } = await this.adapter.build({
      ...(projectBuild ? { projectBuild } : {}),
      name,
      version,
      stage,
      versionRange,
      candidate,
      signal,
      docker: environment === "docker",
      distributionVersion,
      resources,
      network,
      frozen,
      disposeWith: (directory) => {
        if (directory) this.cleanup.push(directory);
      },
    });
    const inventory = await runtimeInventory(installation, "source", signal);
    const snapshot = join(stage, "snapshot");
    await copyRuntimeInventory(inventory, snapshot, signal);
    const locks = sourceFiles.filter((file) =>
      /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|uv\.lock|poetry\.lock|requirements\.txt)$|\.whl$/u.test(
        file.target,
      ),
    );
    return {
      ...extra,
      locked: !projectBuild && locked,
      ...(projectBuild || buildsSource
        ? { artifactMode: "built-on-target" as const }
        : candidate?.kind === "checkout" ? { artifactMode: "source-on-target" as const } : {}),
      version,
      identity: inventory.identity,
      recipeIdentity: recipeIdentity(installation, inventory, sourceFiles, resourceTarget),
      ...(locks.length
        ? {
            dependencyIdentity: runtimeSourceIdentity(
              inventory,
              locks.map((f) => f.target),
              version,
            ),
          }
        : {}),
      ...(distributionVersion === undefined ? {} : { distributionVersion }),
      sourceIdentity: runtimeSourceIdentity(
        inventory,
        sourceFiles
          .filter((file) => !locks.includes(file) || file.target.endsWith(".whl"))
          .map((file) => file.target),
        distributionVersion ?? version,
      ),
      installation: {
        ...installation,
        id: `${name}:${inventory.identity}`,
        files: inventory.files.map((file) => ({ source: join(snapshot, file.target), target: file.target })),
      },
    };
  }

  async dispose() {
    await this.pending?.catch(() => undefined);
    await Promise.all(this.cleanup.map(path => rm(path, { recursive: true, force: true })));
  }
}
