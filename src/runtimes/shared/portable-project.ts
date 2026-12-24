import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { runDockerCommand } from "../../infrastructure/containers/command.js";
import { DOCKER_PLATFORM, PINNED_NODE_IMAGE, PINNED_PYTHON_IMAGE } from "../../infrastructure/containers/runtime-contract.js";
import {
  copyRuntimeInventory, runtimeInventory, runtimeSourceIdentity,
} from "../../infrastructure/runtime-installation/install.js";
import { runtimeSourceFiles } from "./runtime-source.js";
import { pythonEntry, type PortableArtifact, type PortableProject } from "./portable-spec.js";

const receipt = ".arsi-build.json";
const digest = /^[0-9a-f]{64}$/u;

function buildIdentity(runtime: PortableProject) {
  return fingerprintConfig({
    schema: 1, target: DOCKER_PLATFORM, interpreter: PINNED_NODE_IMAGE,
    ...(pythonEntry(runtime.entry) ? { python: PINNED_PYTHON_IMAGE } : {}),
    entry: runtime.entry ?? null, build: runtime.build, portable: runtime.portable ?? null,
  });
}

async function selectedFiles(root: string, portable: PortableArtifact, signal: AbortSignal, frozen = false) {
  const files = await runtimeSourceFiles(root, "runtime", signal, "snapshot", frozen ? [receipt] : []);
  if (files.length !== portable.files.length ||
    files.some(file => !portable.files.includes(file.target.slice("runtime/".length))))
    throw new TypeError("Missing or unexpected portable artifact files");
  for (const file of files) {
    const info = await lstat(join(root, file.target.slice("runtime/".length)));
    if (!info.isFile() || info.nlink !== 1) throw new TypeError("Expected ordinary portable files");
  }
  return files;
}

async function outputDigest(files: SolverRuntimeInput["files"], signal: AbortSignal) {
  return (await runtimeInventory({ id: "custom-output", files, commands: [], probes: [] }, "source", signal)).identity;
}

// Only the submitter executes build steps. Use an isolated context, literal argv,
// no mounts and no package network. BuildKit reuses identical pinned stages.
export async function packagePortable(
  runtime: PortableProject, input: SolverRuntimeInput, environment: string | undefined, signal: AbortSignal,
): Promise<SolverRuntimeInput> {
  const portable = runtime.portable;
  if (!portable) return input;
  if (environment !== "docker") throw new TypeError("runtime.portable requires Docker");
  const inventory = await runtimeInventory({
    id: "custom-source", files: input.files, commands: [], probes: [],
  }, "source", signal);
  const locks = inventory.files.map(file => file.target).filter(file =>
    /\/(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum)$/u.test(file));
  const stage = await mkdtemp(join(tmpdir(), "custom-artifact-"));
  const dispose = () => rm(stage, { recursive: true, force: true });
  try {
    const output = join(stage, "artifact");
    if (portable.image) {
      const context = join(stage, "context");
      await copyRuntimeInventory(inventory, context, signal);
      const dockerfile = [
        "FROM " + portable.image + " AS builder",
        "COPY runtime/ /project/",
        ...runtime.build.flatMap(step => [
          "WORKDIR /project/" + (step.cwd ?? "."),
          "RUN " + JSON.stringify([step.executable, ...step.args]),
        ]),
        "FROM scratch",
        ...portable.files.map(file => "COPY --from=builder " + JSON.stringify(["/project/" + file, "/" + file])),
      ].join("\n");
      await writeFile(join(context, "Dockerfile"), dockerfile + "\n", { signal });
      await runDockerCommand("docker", [
        "build", "--network=none", "--platform", DOCKER_PLATFORM,
        // Docker may automatically copy proxy credentials from the client configuration.
        ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "FTP_PROXY", "ALL_PROXY"].flatMap(
          name => ["--build-arg", name + "=", "--build-arg", name.toLowerCase() + "="],
        ),
        "--output", "type=local,dest=" + output, context,
      ], { signal, env: { ...process.env, DOCKER_BUILDKIT: "1" } });
    } else {
      const selected = inventory.files.filter(file => portable.files.includes(file.target.slice("runtime/".length)));
      if (selected.length !== portable.files.length) throw new TypeError("Missing declared portable file");
      await copyRuntimeInventory({ ...inventory, files: selected }, stage, signal);
    }
    const root = portable.image ? output : join(stage, "runtime");
    const files = await selectedFiles(root, portable, signal);
    const metadata = {
      source: inventory.identity, dependencies: runtimeSourceIdentity(inventory, locks),
      recipe: buildIdentity(runtime), output: await outputDigest(files, signal),
    };
    const marker = join(stage, receipt);
    await writeFile(marker, JSON.stringify(metadata), { signal, mode: 0o600 });
    return { entry: "runtime", files: [...files, { source: marker, target: "runtime/" + receipt }], dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// A worker must never fall back to a checkout path or execute a second build.
export async function verifiedArtifact(runtime: PortableProject, root: string | undefined, environment: string, signal: AbortSignal) {
  const portable = runtime.portable;
  if (!root || !portable || environment !== "docker") throw new TypeError("Missing frozen Docker artifact");
  const marker = join(root, receipt);
  const info = await lstat(marker);
  if (!info.isFile() || info.size > 1024) throw new TypeError("Invalid portable artifact receipt");
  const metadata = expectRecord(JSON.parse(await readFile(marker, { encoding: "utf8", signal })), "portable receipt");
  rejectUnknown(metadata, ["source", "dependencies", "recipe", "output"], "portable receipt");
  const files = await selectedFiles(root, portable, signal, true);
  if (typeof metadata.source !== "string" || !digest.test(metadata.source) ||
      typeof metadata.dependencies !== "string" || !digest.test(metadata.dependencies) ||
      metadata.recipe !== buildIdentity(runtime) ||
      metadata.output !== await outputDigest(files, signal))
    throw new Error("SOURCE_CHANGED: portable artifact or recipe differs from the submitted build");
  return {
    input: { entry: "runtime", files },
    identity: {
      runtimeSourceContent: metadata.source, runtimeDependencyContent: metadata.dependencies,
      runtimeBuildContent: metadata.recipe, runtimeArtifactContent: metadata.output,
      runtimePlatform: DOCKER_PLATFORM, runtimeNodeImage: PINNED_NODE_IMAGE,
      ...(pythonEntry(runtime.entry) ? { runtimePythonImage: PINNED_PYTHON_IMAGE } : {}),
      ...(portable.image ? { runtimeBuilder: portable.image } : {}),
    },
  };
}
