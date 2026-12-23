import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { copyRuntimeInventory, runRuntimeCommand, runtimeInventory } from "../../infrastructure/runtime-installation/install.js";
import { pathEntries, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";

/** Match the Linux/amd64 CPython selected by deepagentsDockerRuntimeInstallation. */
export async function freezeDeepagents(resources: string, version: string,
  candidate: { path: string; kind: "package" | "checkout"; workspace?: string } | undefined, signal: AbortSignal,
  network?: NetworkAccess): Promise<SolverRuntimeInput> {
  const stage = await mkdtemp(join(tmpdir(), "evaluator-deepagents-lock-"));
  const dispose = () => rm(stage, { recursive: true, force: true });
  try {
    const entry = !candidate ? "runtime" : candidate.kind === "checkout" ? "runtime/project" : "runtime/" + basename(candidate.path);
    const files = !candidate ? [] : candidate.kind === "package" ? [{ source: candidate.path, target: entry }]
      : await runtimeSourceFiles(candidate.workspace ?? candidate.path, entry, signal);
    const inventory = await runtimeInventory({ id: "deepagents-input", files, commands: [], probes: [] }, "source", signal);
    await copyRuntimeInventory(inventory, stage, signal);
    const target = candidate ? "deepagents @ " + pathToFileURL(join(stage, entry, candidate.workspace ? "libs/deepagents" : "")).href : "deepagents==" + version;
    await writeFile(join(stage, "request.in"), target + "\n");
    const pins = join(stage, "requirements.txt");
    // On Windows UV_BIN can be the Linux executable destined for the image.
    // Resolve the lock with the native host binary instead.
    const hostUv = process.platform === "win32"
      ? (await pathEntries(["uv.exe"], process.env))[0]
      : process.env.UV_BIN ?? "uv";
    if (!hostUv) throw unavailable("deepagents", "Add the Windows uv.exe to PATH to compile the Linux lock");
    await runRuntimeCommand({ executable: hostUv, args: [
      "pip", "compile", "--no-header", "--no-annotate", "--no-build", "--generate-hashes", "--python-version", "3.12",
      "--python-platform", "x86_64-unknown-linux-gnu", ...(candidate ? ["--no-emit-package", "deepagents"] : []),
      "--output-file", pins, "request.in", join(resources, "pyproject.toml"),
    ] }, stage, signal, network, "host");
    const content = await readFile(pins, { encoding: "utf8", signal });
    if (!content.trim() || /@|:\/\/|^-{1,2}[a-z]/mu.test(content) || !content.includes("--hash=sha256:"))
      throw unavailable("deepagents", "Docker requires a portable hashed wheel lock");
    return { entry, dispose, files: [...files.map(file => ({ ...file, source: join(stage, file.target) })),
      { source: pins, target: "runtime/requirements.txt" }] };
  } catch (error) { await dispose(); throw error; }
}
