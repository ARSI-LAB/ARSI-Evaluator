import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkedPath } from "../core/artifacts/artifacts.js";
import { fingerprintConfig, fingerprintResumeConfig, hasRunFormat } from "../core/results/run-manifest.js";
import { validateRuntimeProvenance } from "../core/results/runtime-provenance.js";
import { assertJsonValue, expectRecord } from "../core/validation/input.js";
import {
  copyRuntimeArchive, parseRuntimeReference, solverRuntimeReference,
} from "../infrastructure/ray/solver-runtime-input.js";
import { copyRuntimeInventory, runtimeInventory } from "../infrastructure/runtime-installation/install.js";
import { verifiedArtifact } from "../runtimes/shared/portable-project.js";
import { createNativeRuntimeProvider, isNativeSolver } from "../runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../runtimes/shared/runtime-source.js";
import { parseInvocation } from "../runtimes/custom/protocol.js";
import { installationFor, parseCustomRuntime } from "../runtimes/custom/runtime.js";

export type PortableArtifactReceipt = {
  runId: string;
  archiveDigest: string;
  sourceDigest: string;
  dependencyDigest: string;
  recipeDigest: string;
  artifactDigest: string;
  platform: string;
  nodeImage: string;
  pythonImage?: string;
  builder?: string;
};

/** Re-check the retained bytes without running user code or consulting the build cache. */
export async function exportPortableArtifact(
  runDirectory: string,
  destination: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<PortableArtifactReceipt> {
  signal.throwIfAborted();
  const directory = resolve(runDirectory);
  const read = async (name: string): Promise<unknown> => {
    const path = await checkedPath(directory, name);
    if (!(await lstat(path)).isFile()) throw new TypeError("Expected a regular run file");
    return JSON.parse(await readFile(path, { encoding: "utf8", signal }));
  };
  const manifest = expectRecord(await read("manifest.json"), "run manifest");
  const { runId } = manifest;
  if (!hasRunFormat(manifest) || manifest.status !== "completed" ||
      typeof runId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(runId))
    throw new TypeError("Expected a completed run");
  const saved = await read("config.yaml");
  assertJsonValue(saved);
  if (fingerprintResumeConfig(saved) !== manifest.configFingerprint) throw new Error("SOURCE_CHANGED: saved configuration");
  const config = expectRecord(saved, "saved config");
  const solver = expectRecord(expectRecord(config.components, "components").solver, "solver");
  const executor = expectRecord(manifest.executorRuntime, "executorRuntime");
  const provenance = validateRuntimeProvenance(manifest.runtimeProvenance);
  if (config.runtimeSlot !== "solver" || expectRecord(config.environment, "environment").name !== "docker" ||
      typeof solver.name !== "string" || (solver.name !== "custom" && !isNativeSolver(solver.name)) ||
      executor.name !== solver.name || executor.slot !== "solver" ||
      provenance.harness !== solver.name || provenance.runtimeReproducibility !== "locked")
    throw new TypeError("Expected a Docker CustomSolver or native CLI project");
  const settings = expectRecord(solver.config, "solver config");
  const source = solver.name === "custom" ? parseCustomRuntime(settings.runtime) : parseRuntimeSource(settings.runtime, true);
  if (!source || !("path" in source) || !source.portable || !source.entry)
    throw new TypeError("Missing portable output selection");
  const runtime = { ...source, build: source.build ?? [] };
  const reference = parseRuntimeReference(executor);
  const retained = solverRuntimeReference({ config: { runtime: await read(".solver-runtime/source.json") } });
  if (!reference || !retained || reference.digest !== retained.digest || reference.entry !== retained.entry ||
      !["runtime", "runtime/engine/runtime"].includes(reference.entry))
    throw new Error("SOURCE_CHANGED: retained archive reference");
  const archive = await checkedPath(directory, ".solver-runtime/" + reference.digest + ".tar.gz");
  if (!(await lstat(archive)).isFile()) throw new TypeError("Expected a regular runtime archive");
  // Never use a previously extracted directory. A mutable copy there could
  // disagree with the archive selected by the run manifest.
  const staging = await mkdtemp(join(tmpdir(), "portable-export-"));
  try {
    const extracted = await copyRuntimeArchive(archive, staging, reference.digest, signal);
    const { input, identity } = await verifiedArtifact(runtime, join(extracted, reference.entry), "docker", signal);
    const entry = source.entry.executable;
    const installation = solver.name === "custom" ? await installationFor(runtime, input, "docker") : {
      id: "native-output", commands: [], probes: [],
      files: input.files.map(file => ({
        ...file, target: file.target.slice("runtime/".length),
        ...(file.target === "runtime/" + entry && !["node", "python", "python3"].includes(entry) ? { executable: true } : {}),
      })),
    };
    const inventory = await runtimeInventory(installation, "source", signal);
    if (Object.entries(identity).some(([key, value]) => provenance[key] !== value))
      throw new Error("SOURCE_CHANGED: portable artifact provenance");
    if (solver.name === "custom") {
      const recipe = fingerprintConfig({
        entry: source.entry, build: runtime.build, invocation: parseInvocation(settings.invocation),
      });
      if (provenance.runtimeContent !== inventory.identity || provenance.runtimeRecipeContent !== recipe)
        throw new Error("SOURCE_CHANGED: portable artifact provenance");
    } else {
      // Verify the native launcher separately. Only the user's output files
      // belong in the export, never the Solver's installation or probes.
      const provider = createNativeRuntimeProvider(solver.name, source, {
        environmentName: "docker", configDirectory: extracted, services: {}, resolvePath: file => join(extracted, file),
        solverRuntimeBinding: { ...reference, file: archive, path: join(extracted, reference.entry) },
      }, settings);
      try {
        const actual = await provider.provenance(signal);
        if (actual.runtimeContent !== provenance.runtimeContent || actual.runtimeRecipeContent !== provenance.runtimeRecipeContent)
          throw new Error("SOURCE_CHANGED: native CLI provenance");
      } finally { await provider.dispose(); }
    }
    const receipt: PortableArtifactReceipt = {
      runId, archiveDigest: reference.digest, sourceDigest: identity.runtimeSourceContent,
      dependencyDigest: identity.runtimeDependencyContent, recipeDigest: identity.runtimeBuildContent,
      artifactDigest: identity.runtimeArtifactContent, platform: identity.runtimePlatform, nodeImage: identity.runtimeNodeImage,
      ...(identity.runtimePythonImage ? { pythonImage: identity.runtimePythonImage } : {}),
      ...(identity.runtimeBuilder ? { builder: identity.runtimeBuilder } : {}),
    };
    const output = resolve(destination);
    await mkdir(output, { mode: 0o700 });
    try {
      await copyRuntimeInventory(inventory, join(output, "files"), signal);
      await writeFile(join(output, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", {
        mode: 0o600, flag: "wx", signal,
      });
    } catch (error) {
      await rm(output, { recursive: true, force: true });
      throw error;
    }
    return receipt;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
