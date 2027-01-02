import { parseProtocol, parseProtocolOptions } from "../core/validation/input.js";
import { parseNativeAuth } from "./user-schema.js";
import { checkCredentialUrl } from "./credentials.js";
import { parseInputModalities } from "../core/validation/multimodal.js";
import { parseReasoningEffort, validateReasoningEffortApi } from "../core/validation/reasoning-effort.js";
import { DEFAULT_LOCAL_CONCURRENCY, DEFAULT_METRICS, KNOWN_APIS, KNOWN_PROVIDERS } from "./defaults.js";
import { expectRecord, rejectUnknown, expectNonEmptyString, expectPositiveInteger, parseSelection } from "../core/validation/input.js";
import { type EffectiveConfig, type ModelConfig, type Selection } from "../core/contracts/config.js";
import { parseHardware } from "./hardware.js";
import { DEFAULT_CLEANUP_TIMEOUT_SECONDS, DEFAULT_UNIT_TIMEOUT_SECONDS } from "../core/policies/timeouts.js";
import { preparationTimeoutMs } from "../core/preparation/preparation-timeout.js";


function parseModelRetry(value: unknown): { maxAttempts: number } {
  const retry = expectRecord(value, "model.retry");
  rejectUnknown(retry, ["maxAttempts"], "model.retry");
  return { maxAttempts: expectPositiveInteger(retry.maxAttempts, "model.retry.maxAttempts") };
}

export function parseModel(model: Record<string, unknown>): ModelConfig {
  rejectUnknown(model, ["name", "nativeAuth", "endpoint", "provider", "api", "apiKey", "apiKeyEnv", "reasoningEffort", "maxTokens", "contextWindow", "retry", "inputModalities"], "model");
  const name = expectNonEmptyString(model.name, "model.name");
  const endpoint =
    model.endpoint === undefined || model.endpoint === null
      ? null
      : expectNonEmptyString(model.endpoint, "model.endpoint");
  if (endpoint) checkCredentialUrl(endpoint, "model.endpoint");
  const provider =
    model.provider === undefined || model.provider === null
      ? null
      : expectNonEmptyString(model.provider, "model.provider");
  const api = model.api === undefined || model.api === null ? null : expectNonEmptyString(model.api, "model.api");

  const nativeAuth = model.nativeAuth === undefined ? undefined : parseNativeAuth(model.nativeAuth);
  if (nativeAuth && (api || provider || endpoint || model.apiKey !== undefined || model.apiKeyEnv !== undefined))
    throw new TypeError("Native authentication conflicts with endpoint, provider, api or API key overrides");
  if (!nativeAuth && provider === null && api === null) {
    throw new TypeError("model must declare a recognized provider or API protocol");
  }
  if (provider !== null && !KNOWN_PROVIDERS.has(provider)) {
    throw new TypeError(`model.provider is not recognized: ${provider}`);
  }
  if (api !== null && !KNOWN_APIS.has(api)) {
    throw new TypeError(`model.api is not recognized: ${api}`);
  }
  const reasoningEffort = model.reasoningEffort === undefined ? undefined : parseReasoningEffort(model.reasoningEffort, "model.reasoningEffort");
  if (!nativeAuth && reasoningEffort !== undefined) validateReasoningEffortApi(reasoningEffort, api, "model.reasoningEffort");
  // Preserve the old persisted shape and resume fingerprint when omitted.
  return {
    name,
    ...(nativeAuth ? { nativeAuth } : {}),
    ...(model.inputModalities === undefined ? {} : { inputModalities: parseInputModalities(model.inputModalities) }),
    endpoint,
    provider,
    api,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: expectPositiveInteger(model.maxTokens, "model.maxTokens") }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: expectPositiveInteger(model.contextWindow, "model.contextWindow") }),
    ...(model.retry === undefined ? {} : { retry: parseModelRetry(model.retry) }),
  };
}

function parseRun(value: unknown, executionConcurrency: number, defaultPreparationMode: "batch" | "pipeline"): EffectiveConfig["run"] {
  if (value === undefined) {
    return { maxUnits: null, unitIds: null, cleanupTimeoutSeconds: DEFAULT_CLEANUP_TIMEOUT_SECONDS, timeoutSeconds: DEFAULT_UNIT_TIMEOUT_SECONDS };
  }
  const run = expectRecord(value, "run");
  rejectUnknown(run, ["maxUnits", "offset", "unitIds", "timeoutSeconds", "cleanupTimeoutSeconds", "sampling", "onError", "preparation"], "run");
  const maxUnits =
    run.maxUnits === undefined || run.maxUnits === null ? null : expectPositiveInteger(run.maxUnits, "run.maxUnits");
  const offset = run.offset;
  if (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) {
    throw new TypeError("run.offset must be a non-negative safe integer");
  }
  let unitIds: string[] | null = null;
  if (run.unitIds !== undefined && run.unitIds !== null) {
    if (!Array.isArray(run.unitIds) || run.unitIds.length === 0) {
      throw new TypeError("run.unitIds must be a non-empty string array");
    }
    unitIds = run.unitIds.map((item, index) => expectNonEmptyString(item, `run.unitIds[${index}]`));
  }
  const cleanupTimeoutSeconds = run.cleanupTimeoutSeconds === undefined ? DEFAULT_CLEANUP_TIMEOUT_SECONDS
    : expectPositiveInteger(run.cleanupTimeoutSeconds, "run.cleanupTimeoutSeconds");
  if (cleanupTimeoutSeconds > 2147453) throw new TypeError("run.cleanupTimeoutSeconds exceeds timer range");
  const timeoutSeconds =
    run.timeoutSeconds === undefined ? DEFAULT_UNIT_TIMEOUT_SECONDS : expectPositiveInteger(run.timeoutSeconds, "run.timeoutSeconds");
  let preparation: EffectiveConfig["run"]["preparation"];
  if (run.preparation !== undefined) {
    const settings = expectRecord(run.preparation, "run.preparation");
    rejectUnknown(settings, ["mode", "concurrency", "lookahead", "environmentTimeoutSeconds", "roundTimeoutSeconds"], "run.preparation");
    const mode = settings.mode === undefined ? defaultPreparationMode : settings.mode;
    if (mode !== "batch" && mode !== "pipeline")
      throw new TypeError('run.preparation.mode must be "batch" or "pipeline"');
    const concurrency = settings.concurrency === undefined ? executionConcurrency : expectPositiveInteger(settings.concurrency, "run.preparation.concurrency");
    const lookahead = settings.lookahead === undefined ? undefined : expectPositiveInteger(settings.lookahead, "run.preparation.lookahead");
    if (lookahead !== undefined && (mode !== "pipeline" || lookahead < concurrency))
      throw new TypeError("run.preparation.lookahead requires pipeline mode and must be at least concurrency");
    const timeouts: { environmentTimeoutSeconds?: number; roundTimeoutSeconds?: number } = {};
    for (const key of ["environmentTimeoutSeconds", "roundTimeoutSeconds"] as const) {
      const value = settings[key];
      if (value === undefined) continue;
      if (typeof value !== "number") throw new TypeError(`run.preparation.${key} must be a positive number`);
      preparationTimeoutMs(value * (key === "environmentTimeoutSeconds" ? Math.min(concurrency, 10) : 1), `run.preparation.${key}`);
      timeouts[key] = value;
    }
    preparation = { mode, concurrency, ...(lookahead === undefined ? {} : { lookahead }), ...timeouts };
  }
  const optional = {
    ...(offset === undefined ? {} : { offset }),
    ...(preparation === undefined ? {} : { preparation }),
  };
  let onError: "abort" | "continue" | undefined;
  if (run.onError !== undefined) {
    if (run.onError !== "abort" && run.onError !== "continue") {
      throw new TypeError('run.onError must be "abort" or "continue"');
    }
    onError = run.onError;
  }
  // Keep omitted optional fields absent so existing saved configuration fingerprints
  // are not changed merely by introducing them.
  if (run.sampling === undefined) {
    return onError === undefined
      ? { maxUnits, unitIds, timeoutSeconds, cleanupTimeoutSeconds, ...optional }
      : { maxUnits, unitIds, timeoutSeconds, cleanupTimeoutSeconds, onError, ...optional };
  }
  const sampling = expectRecord(run.sampling, "run.sampling");
  rejectUnknown(sampling, ["strategy", "seed"], "run.sampling");
  if (sampling.strategy !== "random") {
    throw new TypeError("run.sampling.strategy must be random; omit sampling for source order");
  }
  if (
    typeof sampling.seed !== "number" ||
    !Number.isInteger(sampling.seed) ||
    sampling.seed < 0 ||
    sampling.seed > 0xffff_ffff
  ) {
    throw new TypeError("run.sampling.seed must be an integer between 0 and 4294967295");
  }
  return {
    maxUnits,
    unitIds,
    timeoutSeconds, cleanupTimeoutSeconds,
    sampling: { strategy: "random", seed: sampling.seed },
    ...(onError === undefined ? {} : { onError }),
    ...optional,
  };
}

function parseMetrics(value: unknown): Selection[] {
  if (value === undefined) return DEFAULT_METRICS.map(({ name }) => ({ name, config: {} }));
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("metrics must be a non-empty selection array");
  }
  return value.map((selection, index) => parseSelection(selection, `metrics[${index}]`));
}

export function parseEffectiveConfig(source: Record<string, unknown>): EffectiveConfig {
  const benchmark = parseSelection(source.benchmark, "benchmark");
  const services = Object.fromEntries(Object.entries(expectRecord(source.services, "services"))
    .map(([name, model]) => [name, parseModel(expectRecord(model, `services.${name}`))]));
  const components = Object.fromEntries(Object.entries(expectRecord(source.components, "components")).map(([key, value]) => {
    const path = "components." + key;
    const selection = expectRecord(value, path);
    rejectUnknown(selection, ["name", "config", "service"], path);
    const component = parseSelection({ name: selection.name, config: selection.config }, path);
    if (selection.service === undefined) return [key, component];
    const service = expectNonEmptyString(selection.service, path + ".service");
    if (!Object.hasOwn(services, service)) throw new TypeError(path + ".service references unknown service " + service);
    return [key, { ...component, service }];
  }));
  const fields: unknown = source.benchmarkServiceFields;
  if (fields !== undefined && (!Array.isArray(fields) || fields.some(key => typeof key !== "string" || !Object.hasOwn(benchmark.config, key))))
    throw new TypeError("Invalid benchmark service references");
  const runtimeSlot = source.runtimeSlot === undefined ? undefined : expectNonEmptyString(source.runtimeSlot, "runtimeSlot");
  const output = expectRecord(source.output, "output");
  rejectUnknown(output, ["directory"], "output");
  const scheduler = source.scheduler === undefined ? { name: "local", config: { concurrency: DEFAULT_LOCAL_CONCURRENCY } } : parseSelection(source.scheduler, "scheduler");
  if (scheduler.name === "local" && scheduler.config.concurrency === undefined)
    scheduler.config.concurrency = DEFAULT_LOCAL_CONCURRENCY;
  if (scheduler.config.concurrency !== undefined) scheduler.config.concurrency = expectPositiveInteger(scheduler.config.concurrency, "scheduler.config.concurrency");
  return {
    ...(source.protocolOptions === undefined ? {} : { protocolOptions: parseProtocolOptions(source.protocolOptions) }),
    protocol: parseProtocol(expectNonEmptyString(source.protocol, "protocol")),
    ...(fields?.length && { benchmarkServiceFields: fields }),
    hardware: parseHardware(source.hardware), services, benchmark, components, ...(runtimeSlot && { runtimeSlot }),
    environment: parseSelection(source.environment, "environment"),
    scheduler,
    metrics: parseMetrics(source.metrics),
    reporter: source.reporter === undefined ? { name: "markdown", config: {} } : parseSelection(source.reporter, "reporter"),
    store: source.store === undefined ? { name: "local", config: {} } : parseSelection(source.store, "store"),
    run: parseRun(source.run, typeof scheduler.config.concurrency === "number" ? scheduler.config.concurrency : 1,
      runtimeSlot && scheduler.name === "local" ? "pipeline" : "batch"),
    output: { directory: expectNonEmptyString(output.directory, "output.directory") },
  };
}
