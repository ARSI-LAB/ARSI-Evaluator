import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { RuntimeInstallation } from "../../core/contracts/environment.js";

import {
  DEEPAGENTS_DOCKER_RESOURCES_TARGET,
  deepagentsDockerRuntimeInstallation,
  deepagentsRuntimeInstallation,
} from "./runtime.js";

import { projectCommands, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";

import type { BuildContext } from "../shared/project-build.js";

export type DeepagentsBuild = { deepagentsTarget?: string };

export async function buildDeepagents({
  version,
  stage,
  candidate,
  projectBuild,
  signal,
  docker,
  resources,
  frozen,
}: BuildContext) {
  const extra: DeepagentsBuild = {};
  let sourceFiles: RuntimeInstallation["files"] = [];
  let installation: RuntimeInstallation;
  const constraints = join(stage, "constraints.txt");
  await writeFile(constraints, `deepagents==${version}\n`);
  const root = "deepagents-candidate";
  const target = candidate?.kind === "package" ? `${root}/${basename(candidate.path)}`
    : candidate?.workspace ? `${root}/libs/deepagents` : root;
  sourceFiles = !candidate
    ? []
    : candidate.kind === "package"
      ? [{ source: candidate.path, target }]
      : await runtimeSourceFiles(candidate.workspace ?? candidate.path, root, signal);
  if (candidate) extra.deepagentsTarget = target;
  const locked = docker && frozen !== undefined;
  if (locked && frozen) {
    const lockRoot = candidate ? dirname(frozen) : frozen;
    sourceFiles.push({ source: join(lockRoot, "requirements.txt"), target: "deepagents/requirements.txt" });
  }
  const options = { version, constraints, files: sourceFiles, locked, buildWithResources: projectBuild !== undefined,
    ...(candidate ? { target } : {}) };
  if (docker) {
    if (!resources) throw unavailable("deepagents", "Docker requires the resolved graph");
    installation = await deepagentsDockerRuntimeInstallation(resources, signal, options);
  } else installation = await deepagentsRuntimeInstallation(signal, options);
  if (projectBuild) installation.commands.unshift(...projectCommands(root, projectBuild));
  return {
    installation, sourceFiles, extra, locked,
    ...(docker ? { resourceTarget: DEEPAGENTS_DOCKER_RESOURCES_TARGET } : {}),
  };
}
