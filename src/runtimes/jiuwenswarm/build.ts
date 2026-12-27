import type { RuntimeInstallation } from "../../core/contracts/environment.js";

import {
  JIUWENSWARM_DOCKER_RESOURCES_TARGET,
  JIUWENSWARM_DOCKER_SOURCE_TARGET,
  JIUWENSWARM_LOCAL_SOURCE_TARGET,
  jiuwenswarmCheckoutFiles,
  jiuwenswarmDockerCheckoutFiles,
  jiuwenswarmDistributionProbe,
  jiuwenswarmEnvironmentInstallation,
  jiuwenswarmDockerRuntimeInstallation,
  jiuwenswarmProcessCliProbe,
  jiuwenswarmRuntimeInstallation,
  resolveJiuwenswarmCommand,
  resolveJiuwenswarmPython,
} from "../jiuwenswarm/runtime.js";

import { projectCommands, unavailable } from "../shared/runtime-source.js";

import type { BuildContext } from "../shared/project-build.js";

export type JiuwenswarmBuild = { jiuwenswarmPython?: string; checkout?: boolean };

export async function buildJiuwenswarm({
  name,
  version,
  candidate,
  projectBuild,
  signal,
  docker,
  distributionVersion,
  resources,
}: BuildContext) {
  const extra: JiuwenswarmBuild = {};
  let sourceFiles: RuntimeInstallation["files"] = [];
  let installation: RuntimeInstallation;
  if (!candidate) {
    installation = await jiuwenswarmEnvironmentInstallation(docker, signal, version);
  } else if (distributionVersion === undefined) {
    throw unavailable(name, "missing Python distribution version");
  } else if (candidate.kind === "package") {
    if (docker) throw unavailable(name, "installed Python environments are local only");
    const python = (extra.jiuwenswarmPython = await resolveJiuwenswarmPython(candidate.path));
    installation = await jiuwenswarmRuntimeInstallation(signal);
    installation.probes.push(jiuwenswarmDistributionProbe(python, distributionVersion), jiuwenswarmProcessCliProbe(python));
  } else if (docker) {
    if (projectBuild && !resources) throw unavailable(name, "Custom Docker builds require resolved JiuwenSwarm resources");
    sourceFiles = await jiuwenswarmDockerCheckoutFiles(candidate.path, signal, projectBuild);
    installation = await jiuwenswarmDockerRuntimeInstallation(signal, {
      checkout: candidate.path,
      files: sourceFiles,
      version: distributionVersion,
      ...(projectBuild && resources ? { resources } : {}),
    });
    sourceFiles = [
      ...sourceFiles,
      ...installation.files.filter((file) => file.target.startsWith("jiuwenswarm/deps/")),
    ];
  } else {
    // Immutable source snapshots deliberately exclude .venv. A user-supplied
    // process installation can provide the interpreter and its dependencies.
    // The probes check the distribution and load the staged candidate first.
    extra.checkout = true;
    const command = await localJiuwenswarmProcess(candidate.path);
    if (!command)
      throw unavailable(
        name,
        "the checkout has no prepared local jiuwenswarm-process; run uv sync in the checkout, set JIUWENSWARM_BIN or use Docker",
      );
    const python = (extra.jiuwenswarmPython = await resolveJiuwenswarmPython(command.command));
    const base = await jiuwenswarmRuntimeInstallation(signal);
    sourceFiles = await jiuwenswarmCheckoutFiles(candidate.path, JIUWENSWARM_LOCAL_SOURCE_TARGET, signal);
    installation = {
      ...base,
      files: [...base.files, ...sourceFiles],
      probes: [
        ...base.probes,
        jiuwenswarmDistributionProbe(python, distributionVersion),
        {
          ...jiuwenswarmProcessCliProbe(python),
          env: { PYTHONPATH: `{root}/${JIUWENSWARM_LOCAL_SOURCE_TARGET}` },
        },
      ],
    };
  }
  if (projectBuild) installation.commands.unshift(...projectCommands(docker ? JIUWENSWARM_DOCKER_SOURCE_TARGET : JIUWENSWARM_LOCAL_SOURCE_TARGET, projectBuild));
  return {
    installation, sourceFiles, extra, locked: false,
    ...(docker && projectBuild ? { resourceTarget: JIUWENSWARM_DOCKER_RESOURCES_TARGET } : {}),
  };
}


// A prepared checkout is authoritative. Never fall back to an arbitrary PATH entry.
export async function localJiuwenswarmProcess(checkout: string, explicit = process.env["JIUWENSWARM_BIN"]) {
  const installed = await resolveJiuwenswarmCommand({ JIUWENSWARM_CHECKOUT: checkout });
  if (installed) return installed;
  return externalJiuwenswarmProcess(explicit);
}

// The captured checkout intentionally has no .venv. Only use an explicitly configured environment.
export async function externalJiuwenswarmProcess(explicit = process.env["JIUWENSWARM_BIN"]) {
  if (explicit) return resolveJiuwenswarmCommand({ JIUWENSWARM_BIN: explicit });
  const checkout = process.env["JIUWENSWARM_CHECKOUT"];
  return checkout ? resolveJiuwenswarmCommand({ JIUWENSWARM_CHECKOUT: checkout }) : undefined;
}
