import { benchmarkLayers, profileChain, type ProtocolInput, type ProtocolConfiguration, type ConfigProfile, type ProfileLayer, type ConfigCatalog } from "../../config/profile-schema.js";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "../../core/validation/input.js";

import { driverContract } from "./contracts.js";
import { assertTargetAdapter, type InferenceTargetAdapter } from "./inference-target.js";
import { workloadPresets } from "./workload-presets.js";

type Row = Record<string, unknown>;

function presets(profile: ConfigProfile) {
  return workloadPresets(profile.evaluation?.workloads ?? {});
}

function adaptersFor(profiles: ConfigCatalog) {
  const adapters = new Map<string, InferenceTargetAdapter | undefined>();
  for (const [name, value] of profiles.bindings.get(driverContract.id) ?? []) {
    if (value !== undefined) assertTargetAdapter(value, name);
    adapters.set(name, value);
  }
  return adapters;
}

const record = (value: unknown, path: string) => expectRecord(value === undefined ? {} : value, path);
function without(row: Row, keys: string[]) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
}

type BenchmarkSelection = { name: string; scenario?: string; config?: Row; workload?: Row; collect?: string; concurrency?: number[] };

function expandWorkload(benchmark: BenchmarkSelection, chain: ConfigProfile[]): BenchmarkSelection {
  const { workload, collect, concurrency, ...selection } = benchmark;
  if (workload === undefined && collect === undefined && concurrency === undefined) return selection;
  const type = expectNonEmptyString(workload?.type, "evaluation.workload.type");
  const preset = chain.map(p => presets(p)[type]).findLast(Boolean);
  if (!preset || !workload) throw new TypeError("Unknown evaluation.workload.type " + type + " for " + benchmark.name);
  rejectUnknown(workload, ["type", ...Object.keys(preset.fields)], "evaluation.workload");
  const config = structuredClone(selection.config ?? {});
  function set(path: string, value: unknown) {
    const keys = path.split(".");
    let parent = config;
    for (const key of keys.slice(0, -1)) {
      parent[key] ??= {};
      parent = expectRecord(parent[key], "benchmark.config." + key);
    }
    parent[keys.at(-1)!] = value;
  }
  if (type === "native" && !workload.file && !workload.remoteFile && !Array.isArray(workload.args)) throw new TypeError("evaluation.workload native requires args or file");
  for (const [key, value] of Object.entries(preset.defaults)) set(key, value);
  for (const [key, dest] of Object.entries(preset.fields)) if (workload[key] !== undefined) set(dest, workload[key]);
  if (concurrency !== undefined) {
    if (!Array.isArray(concurrency) || !concurrency.length || new Set(concurrency).size !== concurrency.length) throw new TypeError("evaluation.concurrency must list distinct positive integers");
    concurrency.forEach(n => expectPositiveInteger(n, "evaluation.concurrency"));
    config.concurrency = concurrency;
  }
  const dataOnly = preset.dataOnlyActions?.includes(String(workload.action));
  if (type !== "native" && concurrency === undefined && !dataOnly) config.concurrency ??= [1];
  if (type === "native" && concurrency === undefined) {
    config.nativeConcurrency = true;
  }
  if (dataOnly) {
    if (collect !== undefined || concurrency !== undefined) throw new TypeError("Data-only workloads cannot specify evaluation.collect or evaluation.concurrency");
  } else {
    const mode = collect ?? "performance";
    if (typeof mode !== "string" || !["performance", "profiling", "all"].includes(mode)) throw new TypeError("evaluation.collect must be performance, profiling or all");
    config.measurementMode = mode;
    if (mode === "performance" && config.profiling !== undefined) throw new TypeError("evaluation.collect: performance conflicts with benchmark.config.profiling");
  }
  return { ...selection, scenario: preset.scenario, config };
}

function forbidden(row: Record<string, unknown>, fields: string[], prefix: string, message: string) {
  for (const key of fields) if (Object.hasOwn(row, key)) throw new TypeError(prefix + key + " " + message);
}
function defaultDriver(layer: ProfileLayer) {
  const driver = layer.defaults?.components?.driver;
  return typeof driver === "string" ? driver : driver?.name;
}

function targetDriver(chain: ConfigProfile[], profiles: ConfigCatalog, version: string | undefined, scenario: string | undefined) {
  let selected: string | undefined;
  for (const { layer } of benchmarkLayers(chain, version, scenario)) selected = defaultDriver(layer) ?? selected;
  if (!selected) throw new TypeError("Inference benchmark profile must select a driver");
  if (profiles.profiles.some(profile => profile.role === "driver" && profile.id === selected)) {
    for (const profile of profileChain(profiles.profiles, "driver", selected)) {
      selected = profile.plugin?.name ?? defaultDriver(profile) ?? selected;
    }
  }
  return selected;
}

function validateWorkload({ source, evaluation: b, chain, profiles, benchmark }: ProtocolInput) {
  rejectUnknown(b, ["target", "workload", "collect", "concurrency", "profiling"], "evaluation");
  if (b.target === undefined) throw new TypeError("protocol: infer-engine requires evaluation.target");
  const name = expectNonEmptyString(benchmark.name, "benchmark.name");
  forbidden(benchmark, ["scenario"], "benchmark.", "is selected by the workload and target");
  forbidden(source, ["services"], "", "belongs in target.service");
  const run = expectRecord(source.run ?? {}, "run");
  forbidden(run, ["unitIds", "maxUnits", "offset", "sampling"], "run.", "is a task option; select the load with evaluation.workload.requests or evaluation.workload.traces");
  if (typeof source.scheduler === "object") {
    const scheduler = expectRecord(source.scheduler, "scheduler");
    forbidden(scheduler, ["concurrency"], "scheduler.", "is fixed by the profile; use evaluation.concurrency");
    forbidden(expectRecord(scheduler.config ?? {}, "scheduler.config"), ["concurrency"], "scheduler.config.", "is fixed by the profile; use evaluation.concurrency");
  }

  const workload = expectRecord(b.workload, "evaluation.workload");
  const type = expectNonEmptyString(workload.type, "evaluation.workload.type");
  const preset = chain.map(p => presets(p)[type]).findLast(Boolean);
  if (profiles && !preset) throw new TypeError("Unknown evaluation.workload.type " + type + " for " + name);
  if (preset) rejectUnknown(workload, ["type", ...Object.keys(preset.fields)], "evaluation.workload");
  const dataOnly = preset?.dataOnlyActions?.includes(String(workload.action));
  if (dataOnly) forbidden(b, ["concurrency", "collect"], "evaluation.", "cannot be set for a data-only workload");
  const mapped = chain.flatMap(profile => Object.values(presets(profile)).flatMap(mapping =>
    [...Object.values(mapping.fields).map(path => path.split(".")[0]!), ...Object.keys(mapping.defaults)]));
  const rawConfig = expectRecord(benchmark.config ?? {}, "benchmark.config");
  forbidden(rawConfig, ["mode", "measurementMode", "workload", "concurrency", "profiling", "serviceProfiler", "traceCount", "datasets",
    "dataCount", "durationSeconds", "nativeArgs", "nativeConcurrency", "configFile", "remoteConfigFile", "multimodalGeneration", "multimodalManifest", "multimodalAction",
    ...mapped], "benchmark.config.", "belongs in evaluation.workload, evaluation.concurrency, evaluation.collect or evaluation.profiling");
  return { workload, name, preset, dataOnly, rawConfig };
}

export const inferenceConfiguration: Pick<ProtocolConfiguration, "normalize" | "resolveReferences" | "exportDocument" | "example" | "validateProfile" | "validateResolved" | "inspect"> = {
  example: example => ({ target: "my-target", ...example?.evaluation }),
  validateProfile(settings) {
    rejectUnknown(settings, ["workloads"], "profile.evaluation");
    workloadPresets(settings.workloads);
  },
  validateResolved(config, containsCredential) {
    const args = config.benchmark.config.nativeArgs;
    if (Array.isArray(args) && args.some(arg => typeof arg === "string" && containsCredential(arg)))
      throw new TypeError("evaluation.workload.args contains service credentials. Use the target service binding.");
  },
  inspect(settings) {
    return settings.measurementMode ? { measurement: { collect: settings.measurementMode,
      concurrency: settings.nativeConcurrency ? "configured" : settings.concurrency } } : {};
  },
  async resolveReferences(input, { path: file, env, expand }) {
    const { evaluation } = input;
    const { workload } = validateWorkload(input);
    if (typeof workload.action === "string") workload.action = expand(workload.action, "evaluation.workload.action");
    if (typeof evaluation.target !== "string") return { "evaluation.target": "inline target" };
    const name = expectNonEmptyString(evaluation.target, "evaluation.target");
    const path = resolve(dirname(file), env.EVALUATOR_TARGETS ?? "targets.yaml");
    const registry = expectRecord(parse(await readFile(path, "utf8"), { maxAliasCount: 100 }), "targets file");
    const targets = expectRecord(registry.targets, "targets");
    if (!Object.hasOwn(targets, name)) throw new TypeError("Unknown inference target " + name + " in " + path);
    evaluation.target = structuredClone(targets[name]);
    return { "evaluation.target": "target " + name + " in " + path };
  },
  exportDocument(document, experiment, overrides) {
    const selected = experiment.components.driver?.service;
    if (!selected) return;
    const target = expectRecord(expectRecord(document.evaluation, "evaluation").target, "evaluation.target");
    const service = expectRecord(target.service, "evaluation.target.service");
    const bound = experiment.services[selected]!;
    if (overrides.model !== undefined) service.model = bound.name;
    if (overrides.endpoint !== undefined) service.base_url = bound.endpoint;
    if (overrides.apiKeyEnv !== undefined || overrides.apiKey !== undefined)
      service.api_key = overrides.apiKeyEnv ? "${" + overrides.apiKeyEnv + "}" : "${EVALUATOR_API_KEY}";
  },
  normalize({ source, evaluation: b, chain, profiles, benchmark }) {
    const { workload, name, preset, dataOnly, rawConfig } = validateWorkload({ source, evaluation: b, chain, profiles, benchmark });
    if (typeof b.target === "string") throw new TypeError("Use loadConfig to read a named target");
    const target = expectRecord(b.target, "evaluation.target");
    const raw = { ...benchmark, ...b };
    rejectUnknown(target, ["service", "load"], "target");
    const scenario = preset?.scenario;
    const version = raw.version === undefined ? chain.findLast(profile => profile.defaultVersion)?.defaultVersion : expectNonEmptyString(raw.version, "benchmark.version");
    const implementation = targetDriver(chain, profiles, version, scenario);
    const adapters = adaptersFor(profiles);
    if (!adapters.has(implementation)) throw new TypeError("No inference target registration for driver " + implementation + "; use the registered profile catalog");
    const adapter = adapters.get(implementation);
    const load = record(target.load, "target.load");
    const sections = [...adapters.values()].flatMap(binding => binding ? [binding.loadKey] : []);
    rejectUnknown(load, ["ssh", "tokenizer", "data", ...sections], "target.load");
    if (!adapter && (load.ssh !== undefined || load.tokenizer !== undefined || load.data !== undefined))
      throw new TypeError("No target adapter to bind target.load settings for driver " + implementation);
    const service = record(target.service, "target.service");
    const deployment = ["engine", "ssh", "devices", "traceDirectory", "samplerPython", "analysisPython", "nodeMetrics", "telemetry"];
    rejectUnknown(service, [...deployment, "model", "base_url", "api_key", "provider", "api", "inputModalities", "maxTokens", "contextWindow", "reasoningEffort", "retry"], "target.service");
    const model = without(service, deployment);
    const engine = expectNonEmptyString(service.engine ?? adapter?.defaultEngine ?? "vllm", "target.service.engine");
    if (!(adapter?.engines ?? ["sglang", "vllm"]).includes(engine)) throw new TypeError("Unsupported target.service.engine " + engine + " for " + implementation);
    const binding = adapter?.bind({
      settings: record(load[adapter.loadKey], "target.load." + adapter.loadKey),
      load: { ssh: load.ssh, tokenizer: load.tokenizer, data: record(load.data, "target.load.data") },
      service, engine, workload,
    }) ?? { driverConfig: {} };
    if (!dataOnly) expectNonEmptyString(model.model, "target.service.model");
    const profiling = raw.collect === "profiling" || raw.collect === "all";
    const config: Row = { ...binding.benchmarkDefaults, ...(!dataOnly && !profiling ? binding.performanceDefaults : {}),
      ...record(raw.config, "benchmark.config") };
    if (raw.profiling !== undefined && !["profiling", "all"].includes(String(raw.collect)))
      throw new TypeError("evaluation.profiling requires evaluation.collect: profiling or all");
    if (profiling) {
      const policy = record(raw.profiling, "evaluation.profiling");
      const unit = adapter?.profilingUnit ?? "requests";
      rejectUnknown(policy, ["preset", unit, "exportTimeoutSeconds", "exclusive", "controlTarget"], "evaluation.profiling");
      config.profiling = { ...without(service, [...Object.keys(model), "ssh", "engine", "telemetry"]),
        provider: engine, ...(service.ssh ? { serviceNode: service.ssh } : {}), ...without(policy, [unit]), ...(policy[unit] === undefined ? {} : { traceCount: policy[unit] }) };
    }
    const selected = expandWorkload({ name, config, workload,
      ...(b.collect === undefined ? {} : { collect: expectNonEmptyString(b.collect, "evaluation.collect") }),
      ...(b.concurrency === undefined ? {} : { concurrency: parseConcurrency(b.concurrency) }) }, chain);
    const origins: Record<string, string> = {
      "evaluation.workload.type": "user YAML",
      "evaluation.collect": b.collect === undefined ? "workload default" : "user YAML",
      "evaluation.concurrency": b.concurrency ? "user YAML" : workload.type === "native" ? "native tool" : "workload default",
      "benchmark.config.measurementMode": b.collect === undefined ? "workload default" : "evaluation.collect",
    };
    if (b.concurrency) origins["benchmark.config.concurrency"] = "evaluation.concurrency";
    if (workload.args) origins["benchmark.config.nativeArgs"] = "evaluation.workload.args";
    if (workload.file) origins["benchmark.config.configFile"] = "evaluation.workload.file";
    return { services: dataOnly ? {} : { default: model }, benchmark: { ...benchmark, ...selected },
      components: { driver: { ...(binding.driverName ? { name: binding.driverName } : {}), config: binding.driverConfig } },
      document: { ...source, evaluation: b }, origins };
  },
};

function parseConcurrency(value: unknown): number[] {
  if (!Array.isArray(value)) throw new TypeError("evaluation.concurrency must be an array");
  return value.map(item => expectPositiveInteger(item, "evaluation.concurrency"));
}
