import type { ConfigProfile } from "./profile-schema.js";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../core/validation/input.js";

type Row = Record<string, unknown>;
const record = (value: unknown, path: string) => expectRecord(value === undefined ? {} : value, path);
function without(row: Row, keys: string[]) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
}

export async function bindInferenceTarget(source: Row, file: string, env: Record<string, string | undefined>, profiles: ConfigProfile[]) {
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
  return { source: expandInferenceTarget(source, target, profiles), inline: target, name, path };
}

function agentXSettings(load: Row, service: Row) {
  const solver = record(load.agentx, "target.load.agentx");
  rejectUnknown(solver, ["pythonExecutable", "requestTimeoutSeconds", "tokenizerRevision", "trustRemoteCode", "networkLatency", "cacheDir"], "target.load.agentx");
  const telemetry = ascendTelemetry(load, service);
  return { ...solver, ...(telemetry ? { telemetry } : {}), ...(load.ssh === undefined ? {} : { loadNode: expectNonEmptyString(load.ssh, "target.load.ssh") }),
    ...(load.tokenizer === undefined ? {} : { tokenizer: load.tokenizer }) };
}

function ascendTelemetry(load: Row, service: Row) {
  const telemetry = service.telemetry === undefined ? undefined : { ...expectRecord(service.telemetry, "target.service.telemetry") };
  if (telemetry?.ascend !== undefined) {
    const ascend = expectRecord(telemetry.ascend, "target.service.telemetry.ascend");
    if (ascend.mode === "local" && (service.ssh || load.ssh))
      throw new TypeError("target.service.telemetry.ascend.mode: local requires a local serving node and load generator; use a serving-node exporter or benchmark.collect: profiling");
    if (ascend.mode === "local" && ascend.devices === undefined && Array.isArray(service.devices))
      telemetry.ascend = { ...ascend, devices: service.devices.map(deviceId => ({ deviceId })) };
  }
  return telemetry;
}

function recommendationSettings(load: Row, service: Row) {
  if (load.ssh) throw new TypeError("Recommendation runs the load generator locally");
  const telemetry = ascendTelemetry(load, service);
  if (telemetry?.vllm) throw new TypeError("Use benchmark.config.engineMetrics for recommendation engine metrics");
  const settings = record(load.recommendation, "target.load.recommendation");
  rejectUnknown(settings, ["pythonExecutable", "requestTimeoutSeconds", "lengthToleranceTokens"], "target.load.recommendation");
  return { ...settings, ...(telemetry ? { telemetry } : {}), ...(load.tokenizer === undefined ? {} : { tokenizerPath: load.tokenizer }) };
}

function aisbenchSettings(load: Row) {
  const solver = record(load.aisbench, "target.load.aisbench");
  rejectUnknown(solver, ["pythonExecutable", "version", "aisbenchWorkPath", "workingDirectory", "workRoot", "pollIntervalSeconds", "podInfo"], "target.load.aisbench");
  const ssh = typeof load.ssh === "string" ? { host: load.ssh } : expectRecord(load.ssh, "target.load.ssh");
  return { remote: { ...without(solver, ["version", "podInfo"]), ssh, aisbenchVersion: expectNonEmptyString(solver.version, "target.load.aisbench.version") },
    ...(load.tokenizer === undefined ? {} : { tokenizerPath: load.tokenizer }), ...(solver.podInfo ? { podInfo: solver.podInfo } : {}) };
}

export function expandInferenceTarget(source: Row, target: Row, profiles: ConfigProfile[]) {
  rejectUnknown(target, ["service", "load"], "target");
  const raw = expectRecord(source.benchmark, "benchmark");
  const defaultSolver = profiles.flatMap(profile => {
    const selection = profile.defaults?.benchmark;
    return typeof selection === "object" && selection.solver ? [selection.solver] : [];
  }).at(-1);
  const solverName = typeof defaultSolver === "string" ? defaultSolver : defaultSolver?.name;
  const isAgent = solverName === "agentx-replay";
  const gr = solverName === "sglang-gr";
  const workload = expectRecord(raw.workload, "benchmark.workload");
  const dataOnly = workload.type === "synthetic-multimodal" && ["prepare", "validate"].includes(String(workload.action));
  const load = record(target.load, "target.load");
  rejectUnknown(load, ["ssh", "tokenizer", "agentx", "aisbench", "recommendation", "data"], "target.load");
  const service = target.service === undefined && dataOnly ? {} : expectRecord(target.service, "target.service");
  const deployment = ["engine", "ssh", "devices", "traceDirectory", "samplerPython", "analysisPython", "nodeMetrics", "telemetry"];
  rejectUnknown(service, [...deployment, "model", "base_url", "api_key", "provider", "api", "inputModalities", "maxTokens", "contextWindow", "reasoningEffort", "retry"], "target.service");
  const model = without(service, deployment);
  if (!dataOnly) expectNonEmptyString(model.model, "target.service.model");
  const engine = service.engine ?? (gr ? "sglang" : "vllm");
  if (engine !== "sglang" && engine !== "vllm") throw new TypeError("target.service.engine must be vllm or sglang");
  const data = record(load.data, "target.load.data");
  rejectUnknown(data, ["mmmuParquetDir", "outputDirectory", "corpusPath"], "target.load.data");
  const config = { ...record(raw.config, "benchmark.config") };
  if (gr && engine === "vllm") {
    config.protocol = "vllm";
    config.engineMetrics ??= ["vllm:num_requests_running", "vllm:num_requests_waiting", "vllm:kv_cache_usage_perc"];
  }
  if (workload.type === "synthetic-multimodal" && workload.manifest === undefined)
    config.multimodalGeneration = { ...data, ...(workload.action === "prepare" ? { outputDirectory: data.outputDirectory ?? ".evaluator-prepared" } : {}) };
  if (raw.profiling !== undefined && !["profiling", "all"].includes(String(raw.collect)))
    throw new TypeError("benchmark.profiling requires benchmark.collect: profiling or all");
  if (raw.collect === "profiling" || raw.collect === "all") {
    const policy = record(raw.profiling, "benchmark.profiling");
    const unit = isAgent ? "traces" : "requests";
    rejectUnknown(policy, ["preset", unit, "exportTimeoutSeconds"], "benchmark.profiling");
    config.profiling = { ...without(service, [...Object.keys(model), "ssh", "engine", "telemetry"]),
      provider: engine, ...(service.ssh ? { serviceNode: service.ssh } : {}), ...without(policy, [unit]), ...(policy[unit] === undefined ? {} : { traceCount: policy[unit] }) };
  } else if (!dataOnly && engine === "sglang") config.engineMetrics ??= ["sglang:token_usage", "sglang:num_running_reqs", "sglang:num_queue_reqs"];
  const { target: _target, ...rest } = source;
  const { profiling: _policy, ...benchmark } = raw;
  const settings = gr ? recommendationSettings(load, service) : isAgent ? agentXSettings(load, service) : aisbenchSettings(load);
  return { ...rest, services: dataOnly ? {} : { default: model }, benchmark: { ...benchmark, config, solver: { ...(gr && engine === "vllm" ? { name: "vllm-gr" } : {}), config: settings } } };
}
