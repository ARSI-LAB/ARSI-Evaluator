import { benchmarkLayers, profileChain, type ConfigProfile, type ProfileLayer, type ResolvedProfiles } from "./profile-schema.js";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../core/validation/input.js";

type Row = Record<string, unknown>;
const record = (value: unknown, path: string) => expectRecord(value === undefined ? {} : value, path);
function without(row: Row, keys: string[]) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
}

export async function bindInferenceTarget(source: Row, file: string, env: Record<string, string | undefined>, chain: ConfigProfile[], profiles: ResolvedProfiles) {
  if (source.mode !== "infer-engine") return { source };
  const name = typeof source.target === "string" ? expectNonEmptyString(source.target, "target") : undefined;
  const path = resolve(dirname(file), env.EVALUATOR_TARGETS ?? "targets.yaml");
  let selection = source.target;
  if (name) {
    const registry = expectRecord(parse(await readFile(path, "utf8"), { maxAliasCount: 100 }), "targets file");
    const targets = expectRecord(registry.targets, "targets");
    if (!Object.hasOwn(targets, name)) throw new TypeError("Unknown inference target " + name + " in " + path);
    selection = targets[name];
  }
  const target = expectRecord(selection, "target");
  return { source: expandInferenceTarget(source, target, chain, profiles), inline: target, name, path };
}

function defaultSolver(layer: ProfileLayer) {
  const benchmark = layer.defaults?.benchmark;
  const solver = typeof benchmark === "object" ? benchmark.solver : undefined;
  return typeof solver === "string" ? solver : solver?.name;
}

function targetSolver(chain: ConfigProfile[], profiles: ResolvedProfiles, version: string | undefined, scenario: string | undefined) {
  let selected: string | undefined;
  for (const { layer } of benchmarkLayers(chain, version, scenario)) selected = defaultSolver(layer) ?? selected;
  if (!selected) throw new TypeError("Inference benchmark profile must select a solver");
  if (profiles.some(profile => profile.role === "solver" && profile.id === selected)) {
    for (const profile of profileChain(profiles, "solver", selected)) {
      selected = profile.plugin?.name ?? defaultSolver(profile) ?? selected;
    }
  }
  return selected;
}

export function expandInferenceTarget(source: Row, target: Row, chain: ConfigProfile[], profiles: ResolvedProfiles) {
  rejectUnknown(target, ["service", "load"], "target");
  const raw = expectRecord(source.benchmark, "benchmark");
  const workload = expectRecord(raw.workload, "benchmark.workload");
  const type = expectNonEmptyString(workload.type, "benchmark.workload.type");
  const preset = chain.findLast(profile => profile.workloads?.[type])?.workloads?.[type];
  const dataOnly = preset?.dataOnlyActions?.includes(String(workload.action));
  const scenario = preset?.scenario;
  const version = raw.version === undefined ? chain.findLast(profile => profile.defaultVersion)?.defaultVersion : expectNonEmptyString(raw.version, "benchmark.version");
  const implementation = targetSolver(chain, profiles, version, scenario);
  const adapters = profiles.inferenceTargets;
  if (!adapters?.has(implementation)) throw new TypeError("No inference target registration for solver " + implementation + "; use the registered profile catalog");
  const adapter = adapters.get(implementation);
  const load = record(target.load, "target.load");
  const sections = [...adapters.values()].flatMap(binding => binding ? [binding.loadKey] : []);
  rejectUnknown(load, ["ssh", "tokenizer", "data", ...sections], "target.load");
  if (!adapter && (load.ssh !== undefined || load.tokenizer !== undefined || load.data !== undefined))
    throw new TypeError("No target adapter to bind target.load settings for solver " + implementation);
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
  }) ?? { solverConfig: {} };
  if (!dataOnly) expectNonEmptyString(model.model, "target.service.model");
  const profiling = raw.collect === "profiling" || raw.collect === "all";
  const config: Row = { ...binding.benchmarkDefaults, ...(!dataOnly && !profiling ? binding.performanceDefaults : {}),
    ...record(raw.config, "benchmark.config") };
  if (raw.profiling !== undefined && !["profiling", "all"].includes(String(raw.collect)))
    throw new TypeError("benchmark.profiling requires benchmark.collect: profiling or all");
  if (profiling) {
    const policy = record(raw.profiling, "benchmark.profiling");
    const unit = adapter?.profilingUnit ?? "requests";
    rejectUnknown(policy, ["preset", unit, "exportTimeoutSeconds"], "benchmark.profiling");
    config.profiling = { ...without(service, [...Object.keys(model), "ssh", "engine", "telemetry"]),
      provider: engine, ...(service.ssh ? { serviceNode: service.ssh } : {}), ...without(policy, [unit]), ...(policy[unit] === undefined ? {} : { traceCount: policy[unit] }) };
  }
  const { target: _target, ...rest } = source;
  const { profiling: _policy, ...benchmark } = raw;
  return { ...rest, services: dataOnly ? {} : { default: model }, benchmark: { ...benchmark, config,
    solver: { ...(binding.solverName ? { name: binding.solverName } : {}), config: binding.solverConfig } } };
}
