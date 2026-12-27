import { createHash, type Hash } from "node:crypto";
import type { RuntimeSource } from "../shared/runtime-source.js";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { hashRuntimeSource, stagingFiles, stagingProbe } from "../shared/runtime-files.js";
import { inspect } from "./assets/resources.mjs";
import { disposePiResources, stagePiResources, type StagedPiResources } from "./resources.js";
import { createPiRuntimeInstallation } from "./package-runtime.js";
import { RuntimeError } from "../shared/runtime-process.js";

export type PiRuntime = { staged?: Promise<StagedPiResources> };

export function disposePiRuntime(state: PiRuntime): Promise<void> {
  return disposePiResources(state.staged);
}

export function piDockerOptions(environment: string | undefined, source: RuntimeSource | undefined) {
  return environment === "docker"
    ? { buildWithResources: source !== undefined && "build" in source && source.build !== undefined }
    : undefined;
}

export async function describePiRuntime(
  path: string, artifact: string | undefined, configuration: string | undefined,
  state: PiRuntime, signal: AbortSignal, docker?: ReturnType<typeof piDockerOptions>,
): Promise<RuntimeInstallation> {
  if (artifact === undefined || configuration === undefined)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "Pi resource identity must be verified before preparing its runtime");
  state.staged ??= stagePiResources({ path }, signal);
  const staged = await state.staged;
  if ((await inspect(staged.resourcePath)).digest !== artifact)
    throw new RuntimeError("SOURCE_CHANGED", "Pi resources changed while staging its runtime");
  return docker ? piDockerRuntime(signal, staged, docker.buildWithResources)
    : piRuntimeWithResources(signal, staged, artifact, configuration);
}

export const PI_VERSION = "1.1.0";

export function piInstallerFiles() {
  return stagingFiles(new URL("./assets/install.mjs", import.meta.url), ["ignore"]);
}

export async function piDockerRuntime(
  signal: AbortSignal, resources: StagedPiResources | undefined, buildWithResources: boolean,
): Promise<RuntimeInstallation> {
  const pi = await createPiRuntimeInstallation(signal, resources, buildWithResources);
  // Bridge dependency pins and import probes affect the installation even when
  // the extension code itself is delivered to the attempt.
  const hash = createHash("sha256").update(pi.id).update(JSON.stringify([pi.commands, pi.probes]));
  if (buildWithResources && resources) hash.update((await inspect(resources.resourcePath)).digest);
  return withInstaller(pi, hash, signal);
}

export async function piRuntimeWithResources(
  signal: AbortSignal,
  resources: StagedPiResources,
  artifactDigest: string,
  configurationDigest: string,
): Promise<RuntimeInstallation> {
  const pi = await createPiRuntimeInstallation(signal, resources);
  const hash = createHash("sha256")
    .update(pi.id)
    .update("\0")
    .update(artifactDigest)
    .update("\0")
    .update(configurationDigest);
  return withInstaller(pi, hash, signal);
}

async function withInstaller(pi: RuntimeInstallation, hash: Hash, signal: AbortSignal) {
  const installerFiles = await piInstallerFiles();
  for (const file of installerFiles) await hashRuntimeSource(hash, file.source, signal);
  const id = hash.digest("hex");
  return {
    id: `pi-native:${id}`,
    cacheName: `pi-${PI_VERSION}`,
    files: [...pi.files, ...installerFiles],
    commands: pi.commands,
    probes: [...pi.probes, stagingProbe("pi/assets/install.mjs")],
  };
}
