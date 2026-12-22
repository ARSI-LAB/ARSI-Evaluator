import { createHash } from "node:crypto";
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

export async function describePiRuntime(
  path: string, artifact: string | undefined, configuration: string | undefined,
  state: PiRuntime, signal: AbortSignal,
): Promise<RuntimeInstallation> {
  if (artifact === undefined || configuration === undefined)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "Pi resource identity must be verified before preparing its runtime");
  state.staged ??= stagePiResources({ path }, signal);
  const staged = await state.staged;
  if ((await inspect(staged.resourcePath)).digest !== artifact)
    throw new RuntimeError("SOURCE_CHANGED", "Pi resources changed while staging its runtime");
  return piRuntimeWithResources(signal, staged, artifact, configuration);
}

export const PI_VERSION = "1.1.0";

export function piInstallerFiles() {
  return stagingFiles(new URL("./assets/install.mjs", import.meta.url), ["ignore"]);
}

export async function piRuntimeWithResources(
  signal: AbortSignal,
  resources: StagedPiResources,
  artifactDigest: string,
  configurationDigest: string,
): Promise<RuntimeInstallation> {
  const pi = await createPiRuntimeInstallation(signal, resources);
  const installerFiles = await piInstallerFiles();
  const hash = createHash("sha256")
    .update(pi.id)
    .update("\0")
    .update(artifactDigest)
    .update("\0")
    .update(configurationDigest);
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
