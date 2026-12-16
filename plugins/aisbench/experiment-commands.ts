import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkInferenceService, runPythonProbe, type ExperimentCommands } from "arsi-evaluator";
import { parseAisbenchSshConfig } from "./config.js";
import type { NativeConfig } from "./native-config.js";
import { dependencyProbe } from "./ssh/bundle.js";
import { sshArguments } from "./ssh/client.js";
import { previewNative } from "./command-preview.js";

export const aisbenchCommands: ExperimentCommands<NativeConfig> = {
  async doctor(config, context) {
    const dataOnly = config.multimodalAction === "prepare" || config.multimodalAction === "validate";
    if (!config.measurementMode && !dataOnly) return;
    const { remote, tokenizerPath } = parseAisbenchSshConfig(context.experiment.components.driver?.config);
    const ssh = { ...remote.ssh };
    if (ssh.identityFile) ssh.identityFile = resolve(context.directory, ssh.identityFile);
    if (ssh.knownHostsFile) ssh.knownHostsFile = resolve(context.directory, ssh.knownHostsFile);
    if (ssh.sshConfigFile) ssh.sshConfigFile = resolve(context.directory, ssh.sshConfigFile);
    const load = { python: remote.pythonExecutable, sshArgs: sshArguments(ssh) };
    await context.check("AISBench load node: Python dependencies", async () => {
      const script = await readFile(dependencyProbe, "utf8");
      await runPythonProbe(load, script, { version: remote.aisbenchVersion, gsm8k: config.syntheticWorkload?.dataset === "gsm8k" }, context.signal);
    });
    const paths = [tokenizerPath, remote.workingDirectory, remote.aisbenchWorkPath, config.multimodalManifest,
      config.multimodalGeneration?.mmmuParquetDir].filter((path): path is string => !!path);
    await checkInferenceService(context, {
      load, dataOnly, paths, ...(config.serviceProfiler && !dataOnly ? { profile: config.serviceProfiler } : {}),
    });
  },
  inspect: previewNative,
};
