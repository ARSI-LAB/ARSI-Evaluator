import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkInferenceService, runPythonProbe, type ExperimentCommands } from "arsi-evaluator";
import { parseAisbenchSshConfig } from "./config.js";
import type { NativeConfig } from "./native-config.js";
import { dependencyProbe } from "./ssh/bundle.js";
import { aisbenchBaseUrl, sshArguments } from "./ssh/client.js";
import templates from "./runtime/upstream/command-arguments.json" with { type: "json" };

function render(args: string[], values: Record<string, string>): string[] {
  return args.map(arg => arg.replace(/\{(\w+)\}/gu, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error("Missing AISBench preview argument " + key);
    return values[key]!;
  }));
}

export const aisbenchCommands: ExperimentCommands<NativeConfig> = {
  async doctor(config, context) {
    const dataOnly = config.multimodalAction === "prepare" || config.multimodalAction === "validate";
    if (!config.measurementMode && !dataOnly) return;
    const { remote, tokenizerPath } = parseAisbenchSshConfig(context.experiment.solver.config);
    const ssh = { ...remote.ssh };
    if (ssh.identityFile) ssh.identityFile = resolve(context.directory, ssh.identityFile);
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
  inspect(config, { experiment, origins }) {
    const file = config.configFile ?? config.remoteConfigFile;
    const fixed = config.syntheticWorkload?.dataset === "gsm8k";
    if (!fixed && !file && !config.nativeArgs) return;
    const { solver, services } = experiment;
    const model = solver.service ? services[solver.service] : undefined;
    const endpoint = model?.endpoint ? new URL(aisbenchBaseUrl(model.endpoint)) : undefined;
    const args = config.nativeArgs ?? [];
    const workDir = "<remote-job>/outputs";
    const binding = file ? [config.configFile ? "<uploaded-config>/" + file : file] : render([...templates.service, templates.apiKey], {
      model: model?.name ?? "<model>",
      endpoint: endpoint?.href ?? "<service-url>",
      // urllib.parse in the runner supplies an unbracketed IPv6 hostname for --host-ip.
      host: endpoint?.hostname.replace(/^\[|\]$/gu, "") ?? "<host>",
      port: endpoint?.port || (endpoint?.protocol === "https:" ? "443" : "80"),
      key: "[redacted]",
    });
    const tokenizer = solver.config.tokenizerPath;
    const baseArgs = ["ais_bench", ...binding, ...args, ...render(templates.performance, { workDir }),
      ...(tokenizer ? render(templates.tokenizer, { tokenizer: String(tokenizer) }) : [])];
    const plannedCommands = (config.concurrency ?? [null]).map(batch => ({
      point: batch === null ? "configured" : "c" + batch,
      argv: fixed ? render(templates.fixedGsm8k, { workDir, summarizer: "default_perf",
        warmups: String(config.measurementMode === "profiling" ? 0 : config.syntheticWorkload?.warmups ?? 0) })
        : [...baseArgs, ...(batch === null ? [] : ["--" + templates.batchOption + "=" + batch])],
    }));
    return {
      executable: "ais_bench", arguments: [...(file ? [file] : []), ...args], plannedCommands,
      ...(fixed ? {} : { actualCommandArtifact: "native-plan.json" }),
      ...(solver.service ? { service: solver.service } : {}),
      concurrency: config.concurrency ?? "configured",
      managed: ["service binding", "credentials", "--mode perf", "--work-dir"],
      sources: Object.fromEntries(Object.entries(origins).filter(([key]) => key === "target" || ["benchmark.config.nativeArgs",
        "benchmark.config.configFile", "benchmark.config.measurementMode", "benchmark.config.concurrency"].includes(key))),
    };
  },
};
