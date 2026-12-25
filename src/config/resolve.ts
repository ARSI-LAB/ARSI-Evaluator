import { isCredentialReference } from "./credentials.js";
import { parseDeployment } from "./deployment.js";
import { selectBenchmarkProtocol } from "./protocol-selection.js";
import { gatewayService } from "./model-gateway.js";
import { basename, extname, join } from "node:path";
import { DEFAULT_UNIT_TIMEOUT_SECONDS } from "../core/policies/timeouts.js";
import { selectedRuntimeSlot } from "../core/contracts/component.js";
import { fileURLToPath } from "node:url";
import { parseEffectiveConfig } from "./effective.js";
import { benchmarkLayers, profileChain, validateProfiles, validateProtocolOptions, type ProfileLayer, type ConfigCatalog } from "./profile-schema.js";
import { DEFAULT_LOCAL_CONCURRENCY } from "./defaults.js";
import { expectNonEmptyString, expectRecord } from "../core/validation/input.js";
import { type CliOverrides, type EffectiveConfig, type Selection } from "../core/contracts/config.js";
import { normalizeComponentSelection, normalizeSelection, parseUserConfig, type BenchmarkSelection, type UserConfig } from "./user-schema.js";

export type ConfigOrigins = Record<string, string>;
export type ConfigResolution = {
  source: Record<string, unknown>;
  origins: ConfigOrigins;
  publicBenchmark?: Omit<BenchmarkSelection, "config">;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Arrays replace; changing implementations or source kinds must not retain incompatible options. */
function merge(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) return structuredClone(patch);
  const changedName = patch.name !== undefined && base.name !== undefined && patch.name !== base.name && ("config" in base || "config" in patch);
  if (changedName) return structuredClone(patch);
  if (patch.kind !== undefined && base.kind !== undefined && patch.kind !== base.kind) return structuredClone(patch);
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(patch)])].map(key => [key,
    Object.hasOwn(patch, key) ? merge(base[key], patch[key]) : structuredClone(base[key])]));
}

function trace(value: unknown, path: string, origin: string, origins: ConfigOrigins): void {
  if (Array.isArray(value)) value.forEach((item, index) => trace(item, `${path}.${index}`, origin, origins));
  else if (isRecord(value) && Object.keys(value).length) {
    for (const [key, item] of Object.entries(value)) trace(item, path ? `${path}.${key}` : key, origin, origins);
  } else origins[path] = origin;
}

function clearReplacedOrigins(base: unknown, patch: unknown, path: string, origins: ConfigOrigins): void {
  if (Array.isArray(patch) || !isRecord(patch) || (isRecord(base) && patch.kind !== undefined && base.kind !== undefined && patch.kind !== base.kind)) {
    for (const key of Object.keys(origins)) if (key === path || key.startsWith(`${path}.`)) delete origins[key];
    return;
  }
  if (!isRecord(base)) return;
  if (patch.name !== undefined && base.name !== undefined && patch.name !== base.name && ("config" in base || "config" in patch)) {
    for (const key of Object.keys(origins))
      if (key.startsWith(`${path}.config`) || key === `${path}.service`) delete origins[key];
  }
  for (const [key, item] of Object.entries(patch)) clearReplacedOrigins(base[key], item, path ? `${path}.${key}` : key, origins);
}

function partial(value: Record<string, unknown>): Record<string, unknown> {
  const result = structuredClone(value);
  for (const role of ["environment", "scheduler", "store", "reporter"] as const)
    if (result[role] !== undefined) result[role] = normalizeComponentSelection(result[role], role);
  if (result.benchmark !== undefined) {
    const benchmark = typeof result.benchmark === "string" ? { name: result.benchmark } : expectRecord(result.benchmark, "benchmark");
    result.benchmark = benchmark;
  }
  if (result.components !== undefined) {
    const components = expectRecord(result.components, "components");
    for (const key of Object.keys(components))
      components[key] = normalizeSelection(components[key], "evaluation." + key, [], true);
  }
  if (Array.isArray(result.metrics)) result.metrics = result.metrics.map((item, index) => normalizeSelection(item, `metrics[${index}]`));
  return result;
}

function defaultService(services: Record<string, unknown>): string {
  if (Object.hasOwn(services, "default")) return "default";
  const names = Object.keys(services);
  if (names.length === 1 && names[0]) return names[0];
  throw new TypeError("No default service: declare services.default or set evaluation component service");
}

export function applyOverrides(services: Record<string, unknown>, serviceName: string, overrides: CliOverrides): void {
  if (overrides.apiKey !== undefined && overrides.apiKeyEnv !== undefined) throw new TypeError("apiKey and apiKeyEnv CLI overrides cannot be used together");
  const model = expectRecord(services[serviceName], `services.${serviceName}`);
  if (overrides.model !== undefined) model.name = overrides.model;
  if (overrides.endpoint !== undefined) model.endpoint = overrides.endpoint;
  if (overrides.apiKey !== undefined) { model.apiKey = overrides.apiKey; delete model.apiKeyEnv; }
  if (overrides.apiKeyEnv !== undefined) { model.apiKeyEnv = overrides.apiKeyEnv; delete model.apiKey; }
}

function servicesInput(user: UserConfig, selected: string | undefined, solver: string | undefined, adapters: readonly string[], origins: ConfigOrigins): Record<string, unknown> {
  return Object.fromEntries(Object.entries(user.services).map(([name, model]) => {
    if (model.api_key !== undefined && !isCredentialReference(model.api_key))
      throw new TypeError(`services.${name}.api_key must reference an environment variable as \${NAME}`);
    const path = `services.${name}`;
    let binding;
    if (model.auth !== undefined) {
      if (name !== selected || !adapters.includes(solver ?? ""))
        throw new TypeError(`${path}.auth native requires a selected native adapter (${adapters.join(", ")})`);
      binding = { nativeAuth: model.auth };
    } else if (model.gateway !== undefined) {
      const gateway = user.gateways?.[model.gateway];
      if (!gateway) throw new TypeError(`${path}.gateway references unknown gateway ${model.gateway}`);
      binding = gatewayService(gateway, path, name === selected ? solver : undefined, model.api);
      origins[`${path}.endpoint`] = `gateways.${model.gateway}`;
      origins[`${path}.apiKey`] = `gateways.${model.gateway}`;
      if (model.api === undefined) origins[`${path}.api`] = name === selected ? `solver ${solver}` : "gateway default";
    } else {
      binding = { endpoint: model.base_url, api: model.api ?? "openai-completions",
        ...(model.api_key === undefined ? {} : { apiKey: model.api_key }) };
    }
    return [name, { name: model.model, ...binding,
      ...Object.fromEntries((["provider", "reasoningEffort", "maxTokens", "contextWindow", "retry", "inputModalities"] as const).filter(key => model[key] !== undefined).map(key => [key, model[key]])) }];
  }));
}

function applyProfileDefaults(input: UserConfig, profiles: ConfigCatalog) {
  validateProfiles(profiles);
  const user = parseUserConfig(input);
  const inputBenchmark = typeof user.benchmark === "string" ? { name: user.benchmark } : user.benchmark;
  const { protocol, chain } = selectBenchmarkProtocol(inputBenchmark.name, user.protocol, profiles.profiles);
  const benchmark = inputBenchmark;
  const definition = profiles.protocols.get(protocol);
  const slots = definition?.slots;
  if (!slots) throw new TypeError("Unregistered protocol " + protocol);
  const defaults = Object.fromEntries(Object.entries(slots).flatMap(([name, slot]) =>
    slot.default ? [[name, { name: slot.default, config: {} }]] : []));
  const origins: ConfigOrigins = {};
  let source: Record<string, unknown> = {};
  const apply = (value: Record<string, unknown>, origin: string) => {
    const normalized = partial(value);
    clearReplacedOrigins(source, normalized, "", origins);
    source = expectRecord(merge(source, normalized), "configuration");
    trace(normalized, "", origin, origins);
  };
  apply({ protocol, hardware: "npu", benchmark: { name: benchmark.name, config: {} }, components: defaults,
    environment: { name: "docker", config: {} }, scheduler: { name: "local", config: { concurrency: DEFAULT_LOCAL_CONCURRENCY } },
    store: { name: "local", config: {} }, reporter: { name: "markdown", config: {} },
    metrics: ["success-rate", "duration", "usage"], run: { maxUnits: null, unitIds: null, timeoutSeconds: DEFAULT_UNIT_TIMEOUT_SECONDS, onError: "continue" } }, "framework default");
  const aliases: Record<string, Selection> = {};
  const aliasOrigins: Record<string, string> = {};
  const applyLayer = (layer: ProfileLayer, origin: string, role: string = "benchmark") => {
    if (layer.defaults) apply(layer.defaults, origin);
    if (layer.plugin) apply(role === "benchmark" ? { benchmark: layer.plugin } : { components: { [role]: layer.plugin } }, origin);
    Object.assign(aliases, layer.metricAliases);
    for (const name of Object.keys(layer.metricAliases ?? {})) aliasOrigins[name] = origin;
  };
  const version = benchmark.version ?? chain.map(profile => profile.defaultVersion).filter(value => value !== undefined).at(-1);
  const scenario = benchmark.scenario ?? chain.map(profile => profile.defaultScenario).filter(value => value !== undefined).at(-1);
  for (const [selector, selected] of [["versions", version], ["scenarios", scenario]] as const) {
    if (selected !== undefined && !chain.some(profile => Object.hasOwn(profile[selector] ?? {}, selected)))
      throw new TypeError(`unknown ${selector === "versions" ? "version" : "scenario"} ${selected} for benchmark ${benchmark.name}`);
  }
  for (const { layer, origin } of benchmarkLayers(chain, version, scenario)) applyLayer(layer, origin);
  const canonicalName = expectRecord(source.benchmark, "benchmark").name;
  const benchmarkNameOrigin = origins["benchmark.name"];
  const { name: _name, version: _version, scenario: _scenario, ...benchmarkOptions } = benchmark;
  const overridesBySlot: Record<string, unknown> = {};
  for (const key of Object.keys(slots)) {
    const baseline = expectRecord(source.components, "components")[key];
    const override = user.components?.[key];
    const selected = override === undefined ? baseline : merge(baseline, normalizeSelection(override, "evaluation." + key, [], true));
    if (selected === undefined) continue;
    const selection = normalizeSelection(selected, "evaluation." + key, [], true);
    if (!selection.name || !profiles.profiles.some(p => p.role === key && p.id === selection.name)) continue;
    for (const profile of profileChain(profiles.profiles, key, selection.name)) applyLayer(profile, key + " profile " + profile.id, key);
    const implementation = expectRecord(expectRecord(source.components, "components")[key], key).name;
    const origin = origins["components." + key + ".name"];
    apply({ components: { [key]: { ...selection, name: implementation } } }, "component selection");
    if (origin) origins["components." + key + ".name"] = origin;
    if (override !== undefined) overridesBySlot[key] = { ...normalizeSelection(override, key, [], true), name: implementation };
  }
  apply({ ...user, components: { ...user.components, ...overridesBySlot }, benchmark: { name: canonicalName, ...benchmarkOptions } }, "user YAML");
  if (canonicalName !== benchmark.name && benchmarkNameOrigin) origins["benchmark.name"] = benchmarkNameOrigin;
  return { source, user, benchmark, chain, version, scenario, protocol, definition, slots, origins, aliases, aliasOrigins };
}

/** Resolve the execution target without requiring model bindings or credentials during inspection. */
export function runtimeEnvironment(benchmark: BenchmarkSelection, solver: string, profiles: ConfigCatalog) {
  const { source } = applyProfileDefaults({
    protocol: "harness", benchmark, components: { solver }, services: {},
  }, profiles);
  const selection = normalizeComponentSelection(source.environment, "environment");
  const platform = selection.config?.platform;
  return {
    environment: expectNonEmptyString(selection.name, "environment.name"),
    ...(typeof platform === "string" && { platform }),
  };
}

export function resolveInput(configPath: string, input: UserConfig, profiles: ConfigCatalog, overrides: CliOverrides = {}): ConfigResolution {
  const { source: merged, user, benchmark, chain, version, scenario, protocol, definition, slots, origins, aliases, aliasOrigins } =
    applyProfileDefaults(input, profiles);
  let source = merged;
  const available = user.services;
  const raw = expectRecord(source.components, "components");
  const runtimeSlot = selectedRuntimeSlot(slots, raw);
  let service: string | undefined;
  const components = Object.fromEntries(Object.entries(raw).map(([key, value]) => {
    const slot = slots[key];
    if (!slot || !Object.hasOwn(slots, key)) throw new TypeError("Unknown evaluation component " + key);
    const selection = normalizeSelection(value, "evaluation." + key, [], true);
    const optional = slot.serviceOptionalFor?.includes(selection.name ?? "");
    const auto = (slot.service === "required" && !optional) || ((slot.service === "auto" || optional) && Object.keys(available).length > 0);
    if (selection.service === "$default" || (!selection.service && auto)) {
      if (!Object.keys(available).length) throw new TypeError("services must declare at least one service for " + key);
      selection.service = defaultService(available);
      origins["components." + key + ".service"] = "framework default";
    }
    if (selection.service && !Object.hasOwn(available, selection.service))
      throw new TypeError(key + ".service references unknown service " + selection.service);
    if (key === runtimeSlot) service = selection.service;
    return [key, selection];
  }));
  for (const [name, slot] of Object.entries(slots))
    if (slot.required !== false && !Object.hasOwn(components, name)) throw new TypeError("Missing evaluation component " + name);
  const solver = components[runtimeSlot ?? ""];
  const services = servicesInput(user, service, solver?.name, profiles.nativeAdapters, origins);
  delete source.gateways;
  definition.validateServices?.({ components, service, user, services });
  const rawMetrics = source.metrics;
  if (!Array.isArray(rawMetrics) || !rawMetrics.length) throw new TypeError("metrics must be a non-empty selection array");
  const metrics = rawMetrics.map((item, index) => {
    const metric = normalizeSelection(item, `metrics[${index}]`);
    const alias = metric.name === undefined ? undefined : aliases[metric.name];
    if (!alias) return metric;
    const previous = Object.fromEntries(Object.entries(origins).filter(([path]) => path.startsWith(`metrics.${index}.`)));
    trace(alias, `metrics.${index}`, aliasOrigins[metric.name ?? ""] ?? "profile metric alias", origins);
    Object.assign(origins, previous);
    return merge(alias, { ...metric, name: alias.name });
  });
  const output = expectRecord(source.output ?? {}, "output");
  if (output.directory === undefined) {
    const label = benchmark.name;
    if (!/^[A-Za-z0-9_.-]+$/u.test(label) || label === "." || label === "..") throw new TypeError("benchmark profile name must be a safe output directory name or supply output.directory");
    const filename = basename(configPath, extname(configPath));
    // src/config and dist/config are both two levels below the Evaluator package root.
    output.directory = join(fileURLToPath(new URL("../../", import.meta.url)), "results", label, filename);
    origins["output.directory"] = "generated";
  }
  const settings = expectRecord(expectRecord(source.benchmark, "benchmark").config, "benchmark.config");
  const fields = definition.benchmarkServiceFields?.filter(key => Object.hasOwn(settings, key));
  source = { ...source, services, components, ...(runtimeSlot && { runtimeSlot }), metrics, output,
    ...(fields?.length && { benchmarkServiceFields: fields }) };
  for (const [path, origin] of Object.entries({ ...origins })) {
    if (/^(components|protocolOptions)\./u.test(path)) origins[path.replace(/^(components|protocolOptions)\./u, "evaluation.")] = origin;
  }
  for (const [name, field] of [["model", "name"], ["endpoint", "endpoint"], ["apiKey", "apiKey"], ["apiKeyEnv", "apiKey"]] as const)
    if (overrides[name] !== undefined) origins[`services.${service}.${field}`] = "CLI override";
  for (const name of Object.keys(services)) {
    for (const [publicKey, effectiveKey] of [["model", "name"], ["base_url", "endpoint"], ["api_key", "apiKey"]]) {
      const origin = origins[`services.${name}.${publicKey}`];
      if (origin && origins[`services.${name}.${effectiveKey}`] !== "CLI override") origins[`services.${name}.${effectiveKey}`] = origin;
    }
  }
  if (service !== undefined) applyOverrides(services, service, overrides);
  else if ([overrides.model, overrides.endpoint, overrides.apiKey, overrides.apiKeyEnv].some(v => v !== undefined)) throw new TypeError("Model overrides require a service");
  validateProtocolOptions(protocol, definition, source.protocolOptions === undefined ? undefined : expectRecord(source.protocolOptions, "protocolOptions"));
  const scheduler = expectRecord(source.scheduler, "scheduler");
  const scheduling = expectRecord(scheduler.config, "scheduler.config");
  const deployment = profiles.deployments.get(String(scheduler.name));
  if (!deployment && source.deployment !== undefined) throw new TypeError("Deployment requires scheduler: " + [...profiles.deployments.keys()].join(", "));
  const cleanup = expectRecord(source.run, "run").cleanupTimeoutSeconds;
  const resolved = deployment?.(scheduling, source.deployment, typeof cleanup === "number" ? cleanup : undefined);
  if (resolved !== undefined && source.deployment === undefined) {
    source.deployment = parseDeployment(resolved);
    trace(resolved, "deployment", "framework default", origins);
  }
  const publicBenchmark = chain.some(profile => profile.protocols) && {
    name: benchmark.name, ...(version && { version }), ...(scenario && { scenario }),
  };
  return { source, origins, ...(publicBenchmark && { publicBenchmark }) };
}

/** Resolve public defaults without I/O. Authentication and environment expansion belong to loadConfig. */
export function resolveConfig(configPath: string, userConfig: UserConfig, profiles: ConfigCatalog, overrides: CliOverrides = {}): EffectiveConfig {
  const { source } = resolveInput(configPath, userConfig, profiles, overrides);
  const services = Object.fromEntries(Object.entries(expectRecord(source.services, "services")).map(([name, value]) => {
    const { apiKey: _key, apiKeyEnv: _env, ...model } = expectRecord(value, `services.${name}`);
    return [name, model];
  }));
  return parseEffectiveConfig({ ...source, services });
}
