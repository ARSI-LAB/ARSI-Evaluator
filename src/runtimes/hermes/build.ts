import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimeInstallation } from "../../core/contracts/environment.js";

import { hermesRuntimeInstallation, resolveHermesRelease } from "../hermes/runtime.js";

import { projectCommands, runtimeSourceFiles } from "../shared/runtime-source.js";

import type { BuildContext } from "../shared/project-build.js";

export async function buildHermes({
  version,
  stage,
  candidate,
  projectBuild,
  signal,
  docker,
  network,
  frozen,
}: BuildContext) {
  let sourceFiles: RuntimeInstallation["files"] = [];
  let installation: RuntimeInstallation;
  if (candidate) sourceFiles = await runtimeSourceFiles(candidate.path, "hermes-agent", signal);
  const commit = candidate
    ? undefined
    : frozen
      ? String(JSON.parse(await readFile(join(frozen, "hermes-commit.json"), { encoding: "utf8", signal })))
      : await resolveHermesRelease(version, signal, network);
  if (commit) {
    const pin = join(stage, "hermes-commit");
    await writeFile(pin, commit);
    sourceFiles.push({ source: pin, target: "hermes/release-commit" });
  }
  installation = await hermesRuntimeInstallation(signal, network, docker, {
    version,
    ...(commit ? { commit } : {}),
    ...(candidate ? { files: sourceFiles } : {}),
  });
  if (commit) installation.files.push(...sourceFiles);
  if (projectBuild) installation.commands.unshift(...projectCommands("hermes-agent", projectBuild));
  return { installation, sourceFiles, extra: {}, locked: false };
}
