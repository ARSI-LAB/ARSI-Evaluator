import { parseInputModalities } from "../core/validation/multimodal.js";
import { parseGateways, type GatewayInput } from "./model-gateway.js";
import type { HardwareKind } from "../core/contracts/hardware.js";
import { parseHardware } from "./hardware.js";
import { parseDeployment, type Deployment } from "./deployment.js";
import { expectNonEmptyString, expectPositiveInteger, expectRecord, parseProtocol, parseProtocolOptions, rejectUnknown } from "../core/validation/input.js";
import type { EffectiveConfig, ProtocolName, ReasoningEffort } from "../core/contracts/config.js";
import { parseReasoningEffort } from "../core/validation/reasoning-effort.js";

export type PluginSelection = { name?: string; config?: Record<string, unknown>; service?: string };
export type EnvironmentInput = Omit<PluginSelection, "service"> & { platform?: string };
export type SchedulerInput = Omit<PluginSelection, "service"> & { concurrency?: number; nodes?: number };
export type BenchmarkSelection = Omit<PluginSelection, "service"> & {
  name: string;
  version?: string;
  scenario?: string;
};
export function parseNativeAuth(value: unknown): import("../core/contracts/config.js").NativeAuth {
  if (value === "native") return { mode: "native" };
  const config = expectRecord(value, "service.auth");
  rejectUnknown(config, ["mode", "source"], "service.auth");
  if (config.mode !== "native" || (config.source !== undefined && config.source !== "managed" && config.source !== "system"))
    throw new TypeError("service.auth requires mode native and optional source system or managed");
  return config.source === undefined ? { mode: "native" } : { mode: "native", source: config.source };
}

export type ServiceInput = {
  inputModalities?: import("../core/contracts/task.js").InputModality[];
  model: string;
  api?: string;
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  contextWindow?: number;
  retry?: { maxAttempts: number };
} & (
  | { auth?: never; base_url: string; api_key?: string; provider?: string; gateway?: never }
  | { auth: "native" | import("../core/contracts/config.js").NativeAuth; gateway?: never; api?: never; base_url?: never; api_key?: never; provider?: never }
  | { auth?: never; gateway: string; base_url?: never; api_key?: never; provider?: never }
);
export type UserConfig = {
  protocol?: ProtocolName;
  protocolOptions?: EffectiveConfig["protocolOptions"];
  components?: Record<string, string | PluginSelection>;
  /** Defaults to NPU in public experiment YAML. */
  hardware?: HardwareKind;
  deployment?: Deployment;
  gateways?: Record<string, GatewayInput>;
  services: Record<string, ServiceInput>;
  benchmark: string | BenchmarkSelection;
  environment?: string | EnvironmentInput;
  scheduler?: string | SchedulerInput;
  store?: string | PluginSelection;
  reporter?: string | PluginSelection;
  metrics?: (string | PluginSelection)[];
  run?: Partial<EffectiveConfig["run"]>;
  output?: { directory?: string };
};

/** Normalize only public shortcuts. Private plugin options remain owned by their validator. */
export function normalizeSelection(value: unknown, path: string, flat: readonly string[] = [], route = false): PluginSelection {
  if (typeof value === "string") return { name: expectNonEmptyString(value, path), config: {} };
  const record = expectRecord(value, path);
  rejectUnknown(record, ["name", "config", ...(route ? ["service"] : []), ...flat], path);
  const config = record.config === undefined ? {} : structuredClone(expectRecord(record.config, `${path}.config`));
  for (const key of flat) {
    if (Object.hasOwn(record, key)) {
      if (Object.hasOwn(config, key)) throw new TypeError(`${path}.${key} duplicates ${path}.config.${key}`);
      config[key] = record[key];
    }
  }
  return {
    ...(record.name === undefined ? {} : { name: expectNonEmptyString(record.name, `${path}.name`) }),
    config,
    ...(record.service === undefined ? {} : { service: expectNonEmptyString(record.service, `${path}.service`) }),
  };
}

export function normalizeComponentSelection(value: unknown, role: "environment" | "scheduler" | "store" | "reporter"): PluginSelection {
  const flat: string[] = [];
  if (role === "environment") flat.push("platform");
  else if (role === "scheduler") flat.push("concurrency", "nodes");
  return normalizeSelection(value, role, flat);
}

export function parseUserConfig(value: unknown): UserConfig {
  const record = expectRecord(value, "configuration");
  rejectUnknown(record, ["protocol", "protocolOptions", "components", "hardware", "gateways", "services", "benchmark", "environment", "scheduler", "store", "reporter", "metrics", "run", "output", "deployment"], "configuration");
  if (record.gateways !== undefined && record.protocol !== undefined && record.protocol !== "harness") throw new TypeError("gateways requires harness protocol");
  const gateways = record.gateways === undefined ? undefined : parseGateways(record.gateways);
  const services = expectRecord(record.services ?? {}, "services");
  const parsedServices: UserConfig["services"] = {};
  for (const [name, service] of Object.entries(services)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(name)) throw new TypeError(`services.${name} is not a valid service name`);
    const entry = expectRecord(service, `services.${name}`);
    const path = `services.${name}`;
    rejectUnknown(entry, ["model", "auth", "gateway", "base_url", "api_key", "api", "provider", "reasoningEffort", "maxTokens", "contextWindow", "retry", "inputModalities"], path);
    const model = expectNonEmptyString(entry.model, `${path}.model`);
    let parsed: ServiceInput;
    if (entry.auth !== undefined) {
      if (record.protocol !== undefined && record.protocol !== "harness") throw new TypeError("native authentication requires harness protocol");
      for (const key of ["base_url", "api_key", "provider", "api", "gateway"]) {
        if (entry[key] !== undefined) throw new TypeError(`${path}.auth cannot be combined with ${key}`);
      }
      parsed = { model, auth: parseNativeAuth(entry.auth) };
    } else if (entry.gateway !== undefined) {
      const gateway = expectNonEmptyString(entry.gateway, `${path}.gateway`);
      if (!gateways || !Object.hasOwn(gateways, gateway)) throw new TypeError(`${path}.gateway references unknown gateway ${gateway}`);
      for (const key of ["base_url", "api_key", "provider"]) {
        if (entry[key] !== undefined) throw new TypeError(`${path}.gateway cannot be combined with ${key}`);
      }
      parsed = { model, gateway };
    } else {
      parsed = { model, base_url: expectNonEmptyString(entry.base_url, `${path}.base_url`) };
      for (const key of ["api_key", "provider"] as const)
        if (entry[key] !== undefined) parsed[key] = expectNonEmptyString(entry[key], `${path}.${key}`);
    }
    if (entry.api !== undefined) parsed.api = expectNonEmptyString(entry.api, `${path}.api`);
    if (entry.inputModalities !== undefined) parsed.inputModalities = parseInputModalities(entry.inputModalities);
    if (entry.reasoningEffort !== undefined) parsed.reasoningEffort = parseReasoningEffort(entry.reasoningEffort, `services.${name}.reasoningEffort`);
    if (entry.maxTokens !== undefined) parsed.maxTokens = expectPositiveInteger(entry.maxTokens, `services.${name}.maxTokens`);
    if (entry.contextWindow !== undefined) parsed.contextWindow = expectPositiveInteger(entry.contextWindow, `services.${name}.contextWindow`);
    if (entry.retry !== undefined) {
      const retry = expectRecord(entry.retry, `services.${name}.retry`);
      rejectUnknown(retry, ["maxAttempts"], `services.${name}.retry`);
      parsed.retry = { maxAttempts: expectPositiveInteger(retry.maxAttempts, `services.${name}.retry.maxAttempts`) };
    }
    parsedServices[name] = parsed;
  }
  const rawBenchmark = typeof record.benchmark === "string" ? { name: record.benchmark } : expectRecord(record.benchmark, "benchmark");
  rejectUnknown(rawBenchmark, ["name", "config", "version", "scenario"], "benchmark");
  const benchmark: BenchmarkSelection = {
    name: expectNonEmptyString(rawBenchmark.name, "benchmark.name"),
    ...(rawBenchmark.config === undefined ? {} : { config: structuredClone(expectRecord(rawBenchmark.config, "benchmark.config")) }),
    ...(rawBenchmark.version === undefined ? {} : { version: expectNonEmptyString(rawBenchmark.version, "benchmark.version") }),
    ...(rawBenchmark.scenario === undefined ? {} : { scenario: expectNonEmptyString(rawBenchmark.scenario, "benchmark.scenario") }),
  };
  const components = Object.fromEntries(Object.entries(expectRecord(record.components ?? {}, "components"))
    .map(([key, value]) => [key, normalizeSelection(value, "evaluation." + key, [], true)]));
  const result: UserConfig = { ...(record.protocol === undefined ? {} : { protocol: parseProtocol(record.protocol) }), services: parsedServices, components, benchmark,
    ...(record.protocolOptions === undefined ? {} : { protocolOptions: parseProtocolOptions(record.protocolOptions) }),
    ...(gateways === undefined ? {} : { gateways }),
    ...(record.hardware === undefined ? {} : { hardware: parseHardware(record.hardware) }),
    ...(record.deployment === undefined ? {} : { deployment: parseDeployment(record.deployment) }) };
  for (const role of ["environment", "scheduler", "store", "reporter"] as const) {
    if (record[role] !== undefined) result[role] = normalizeComponentSelection(record[role], role);
  }
  if (record.metrics !== undefined) {
    if (!Array.isArray(record.metrics) || !record.metrics.length) throw new TypeError("metrics must be a non-empty selection array");
    result.metrics = record.metrics.map((item, index) => normalizeSelection(item, `metrics[${index}]`));
  }
  if (record.run !== undefined) result.run = structuredClone(expectRecord(record.run, "run"));
  if (record.output !== undefined) {
    const output = expectRecord(record.output, "output");
    rejectUnknown(output, ["directory"], "output");
    result.output = output.directory === undefined ? {} : { directory: expectNonEmptyString(output.directory, "output.directory") };
  }
  return result;
}
