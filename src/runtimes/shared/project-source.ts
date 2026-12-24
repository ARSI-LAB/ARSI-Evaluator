import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { releaseInput, wantsLatest } from "./latest.js";
import type { Project, ProjectBuild, ProjectBuilder, ProjectVersion } from "./project-build.js";
import type { InspectResources, ResourceIdentity } from "./resource-tree.mjs";
import { exactNpmVersion, fileInfo, runtimeSourceFiles, unavailable, type RuntimeSource } from "./runtime-source.js";
import { solverSource, type SolverSource, type SourceInput, type SourceInspection } from "./solver-source.js";
import { assertHarnessVersionCompatible } from "./version-range.js";

type PathSource = Exclude<RuntimeSource, { version: string }>;
type Latest = (signal: AbortSignal, network?: NetworkAccess) => Promise<string>;
export type DetectProject = (root: string) => Promise<Project | undefined>;
export type ProjectSource<T extends object, R extends ResourceIdentity> = SolverSource<R> & ProjectBuilder<T> & {
  latest: Latest;
  discover(source: PathSource, directory: string, env: NodeJS.ProcessEnv): Promise<Project>;
};

type ProjectAdapter<T extends object, R extends ResourceIdentity> = {
  name: string;
  inspectResources: InspectResources<R>;
  checkout(env: NodeJS.ProcessEnv): string | undefined;
  detect: DetectProject;
  local(env: NodeJS.ProcessEnv, detect: DetectProject): Promise<Project | undefined>;
  reuse?: false;
  version?(version: string): ProjectVersion;
  inspect?(request: SourceInspection, project?: Project): Promise<Pick<SolverRuntimeInspection,
    "reproducibility" | "diagnostic" | "buildSystem" | "preparation" | "dependencyLock">>;
  release: {
    latest: Latest;
    freeze(request: SourceInput, version: string, range: string): Promise<{
      input?: SolverRuntimeInput;
      metadata?: Record<string, unknown>;
    }>;
  } | { installed: string; unavailable: string };
  freezeProject?(request: SourceInput, project: Project): Promise<SolverRuntimeInput | undefined>;
  build: ProjectBuild<T>;
};

export async function projectFiles(project: Project, signal: AbortSignal): Promise<SolverRuntimeInput> {
  if ((await fileInfo(project.path))?.isFile()) {
    const entry = `runtime/${basename(project.path)}`;
    return { entry, files: [{ source: project.path, target: entry }] };
  }
  const files = await runtimeSourceFiles(project.workspace ?? project.path, "runtime", signal, project.kind);
  return { entry: "runtime", files };
}

/** Project discovery and build policy belong to the native adapter. */
export function projectSource<T extends object, R extends ResourceIdentity>(
  adapter: ProjectAdapter<T, R>,
): ProjectSource<T, R> {
  const { name, release } = adapter;
  const detect: DetectProject = async path => {
    if (await fileInfo(path)) return adapter.detect(await realpath(path));
  };

  async function discover(source: PathSource, directory: string, env: NodeJS.ProcessEnv) {
    if ("path" in source) {
      const found = await detect(resolve(directory, source.path));
      if (source.build && found?.kind !== "checkout")
        throw unavailable(name, "runtime.build requires a source checkout");
      if (!found)
        throw unavailable(name, "runtime.path does not point to a supported source checkout or installable package");
      return found;
    }
    const explicit = adapter.checkout(env);
    const found = explicit ? await detect(explicit) : await adapter.local(env, detect);
    if (!found) throw unavailable(name, explicit
      ? "the configured local checkout has an unsupported layout"
      : "no portable local installation was found; use runtime.path with the Harness checkout or a supported package");
    return found;
  }

  async function resolveSource(source: RuntimeSource, directory: string, env: NodeJS.ProcessEnv):
    Promise<ProjectVersion & { candidate?: Project }> {
    if ("version" in source) {
      if ("unavailable" in release) throw unavailable(name, release.unavailable);
      return { compatibility: exactNpmVersion(source.version, name) };
    }
    if ("source" in source && adapter.reuse === false)
      throw unavailable(name, "this adapter requires a managed environment; use runtime.path for an explicit build");
    const candidate = await discover(source, directory, env);
    const version = adapter.version?.(candidate.version) ?? { compatibility: exactNpmVersion(candidate.version, name) };
    return { ...version, candidate };
  }

  async function latest(signal: AbortSignal, network?: NetworkAccess) {
    if ("unavailable" in release) throw unavailable(name, "no managed latest release available");
    return release.latest(signal, network);
  }

  const runtime = solverSource({
    name,
    inspectResources: adapter.inspectResources,
    async inspect(request, range) {
      const { source, directory, env, environment } = request;
      const selection = !source ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
      if (environment === "docker" && selection === "local")
        throw unavailable(name, "cannot migrate installed dependencies; select runtime.path to build for Docker");
      const selected = !source || (wantsLatest(source) && "latest" in release)
        ? { compatibility: "installed" in release ? release.installed : "latest" }
        : await resolveSource(source, directory, env);
      if (selected.compatibility !== "latest") assertHarnessVersionCompatible(selected.compatibility, range);
      return {
        ...await adapter.inspect?.(request, selected.candidate),
        ...(selection === "local" ? { reproducibility: "limited" } as const : {}),
        ...(source && "build" in source && source.build
          ? { preparation: "build", buildSystem: "custom", reproducibility: "limited" } as const : {}),
        harness: name,
        source: selection,
        kind: selected.candidate?.kind ?? "managed",
        version: selected.distribution ?? selected.compatibility,
        status: "recognized",
      };
    },
    async input(request, range) {
      const { source, directory, signal, network, environment } = request;
      if (!source || "version" in source) {
        if ("unavailable" in release) {
          if (source) throw unavailable(name, release.unavailable);
          return;
        }
        const moving = wantsLatest(source);
        const version = moving ? await latest(signal, network) : exactNpmVersion(source.version, name);
        assertHarnessVersionCompatible(version, range);
        const { input, metadata } = await release.freeze(request, version, range);
        return moving || metadata ? releaseInput(name, version, signal, input, metadata) : input;
      }
      if (environment === "docker" && "source" in source)
        throw unavailable(name, "cannot migrate installed dependencies; select runtime.path to build for Docker");
      const { compatibility, candidate } = await resolveSource(source, directory, process.env);
      assertHarnessVersionCompatible(compatibility, range);
      if (!candidate) throw unavailable(name, "missing runtime project");
      if (adapter.freezeProject) return adapter.freezeProject(request, candidate);
      return projectFiles(candidate, signal);
    },
  });

  return { ...runtime, latest, discover, resolve: resolveSource, build: adapter.build };
}
