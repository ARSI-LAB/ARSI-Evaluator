import { redactSecrets, type ExperimentCommands, type EffectiveConfig } from "arsi-evaluator";
import { concurrencyPoints, diagnosticRequestCount, diagnosticWindow, type NativeConfig } from "./native-config.js";
import { aisbenchBaseUrl } from "./ssh/client.js";
import templates from "./runtime/upstream/command-arguments.json" with { type: "json" };

const workDir = "<remote-job>/outputs";

function render(args: string[], values: Record<string, string>): string[] {
  return args.map(arg => arg.replace(/\{(\w+)\}/gu, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error("Missing AISBench preview argument " + key);
    return values[key]!;
  }));
}

function structuredArgs(config: NativeConfig): string[] {
  const args: string[] = [];
  for (const field of Object.keys(templates.fields) as (keyof typeof templates.fields)[]) {
    const value = config[field];
    // The installed parser decides whether streaming is a CLI switch or a backend setting.
    if (value === undefined || field === "stream") continue;
    const flag = "--" + templates.fields[field];
    if (Array.isArray(value)) {
      if (value.length === 1) args.push(flag + "=" + value[0]);
      else args.push(flag, ...value.map(String));
    } else if (typeof value === "boolean") {
      if (value) args.push(flag);
    } else {
      args.push(flag + "=" + JSON.stringify(redactSecrets(value)));
    }
  }
  if (config.pressureSeconds !== undefined) {
    for (const [key, value] of Object.entries(templates.pressureSeconds))
      args.push(value === "{value}" ? "--" + key + "=" + config.pressureSeconds : "--" + key);
  }
  return args;
}

function nativeArgv(config: NativeConfig, experiment: EffectiveConfig, service: string | undefined) {
  const file = config.configFile ?? config.remoteConfigFile;
  const model = service ? experiment.services[service] : undefined;
  const endpoint = model?.endpoint ? new URL(aisbenchBaseUrl(model.endpoint)) : undefined;
  const args = config.nativeArgs ?? [];
  const binding = file ? [config.configFile ? "<uploaded-config>/" + file : file] : render([...templates.service, templates.apiKey], {
    model: model?.name ?? "<model>",
    endpoint: endpoint?.href ?? "<service-url>",
    // urllib.parse in the runner supplies an unbracketed IPv6 hostname for --host-ip.
    host: endpoint?.hostname.replace(/^\[|\]$/gu, "") ?? "<host>",
    port: endpoint?.port || (endpoint?.protocol === "https:" ? "443" : "80"),
    key: "[redacted]",
  });
  const tokenizer = experiment.components.driver?.config.tokenizerPath;
  const datasetArgs = config.backend ? ["--models", ...config.backend, "--datasets", ...(config.datasets ?? []).map(d => d.name),
    "--summarizer", config.summarizer ?? "default_perf"] : [];
  return ["ais_bench", ...datasetArgs, ...binding, ...args, ...render(templates.performance, { workDir }),
    ...(tokenizer ? render(templates.tokenizer, { tokenizer: String(tokenizer) }) : []), ...structuredArgs(config)];
}

export const previewNative: NonNullable<ExperimentCommands<NativeConfig>["inspect"]> = (config, { experiment, origins }) => {
  const file = config.configFile ?? config.remoteConfigFile;
  const fixed = config.syntheticWorkload?.dataset === "gsm8k";
  if (!fixed && !file && !config.nativeArgs && !config.datasets) return;
  const plannedCommands = [];
  const phases = config.measurementMode === "all" ? ["performance", "profiling"] : [config.measurementMode ?? "performance"];
  for (const { batch, native } of concurrencyPoints(config)) {
    const point = batch === null ? "configured" : "c" + batch;
    for (const phase of phases) {
      const diagnostic = phase === "profiling";
      const selected = diagnostic ? diagnosticWindow(native, diagnosticRequestCount(native)) : native;
      const service = diagnostic ? config.serviceProfiler?.service ?? experiment.components.driver?.service : experiment.components.driver?.service;
      const argv = fixed ? render(templates.fixedGsm8k, { workDir, summarizer: "default_perf",
        warmups: String(diagnostic ? 0 : native.syntheticWorkload?.warmups ?? 0) }) : nativeArgv(selected, experiment, service);
      plannedCommands.push({ point, phase, argv, ...(!fixed && (selected.stream !== undefined || selected.options) ? {
        parserOptions: { ...(selected.stream !== undefined && { stream: selected.stream }), ...(selected.options && { options: redactSecrets(selected.options) }) },
      } : {}) });
    }
  }
  return {
    executable: "ais_bench", arguments: [...(file ? [file] : []), ...(config.nativeArgs ?? [])], plannedCommands,
    ...(fixed ? {} : { actualCommandArtifact: "native-plan.json" }),
    ...(experiment.components.driver?.service ? { service: experiment.components.driver?.service } : {}),
    concurrency: config.concurrency ?? "configured",
    managed: ["service binding", "credentials", "--mode perf", "--work-dir"],
    sources: Object.fromEntries(Object.entries(origins).filter(([key]) => key === "target" || ["benchmark.config.nativeArgs",
      "benchmark.config.configFile", "benchmark.config.measurementMode", "benchmark.config.concurrency", "benchmark.config.pressureSeconds"].includes(key))),
  };
};
