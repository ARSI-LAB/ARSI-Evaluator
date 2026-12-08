import { posix } from "node:path";
import type { JsonValue } from "arsi-evaluator";
import { expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "./validation.js";

import { nativeArguments, parseServiceProfile, type ServiceProfileConfig } from "arsi-evaluator";
import { parseWorkload, type AisbenchWorkload } from "./config.js";

type Dataset = { name: string; abbr?: string; config?: Record<string, JsonValue> };
type ImageScenario = "single_1080p" | "multi_720p_5";
type MultimodalGeneration = {
  imageScenario: ImageScenario[];
  textTokens: number;
  outputTokens?: number;
  mmmuParquetDir: string;
  corpusPath?: string;
  outputDirectory?: string;
};
const aisbenchManagedArgs = ["--agent-api-key","--api-key","--api-base","--ak","-k","--env-file","--mode","-m","--work-dir","-w","--url","--model-name","--host-ip","--host-port","--config-dir","--reuse"];

export type NativeConfig = {
  nativeArgs?: string[]; nativeConcurrency?: boolean;
  syntheticText?: true; syntheticWorkload?: AisbenchWorkload;
  measurementMode?: "performance" | "profiling" | "all";
  serviceProfiler?: ServiceProfileConfig;
  engineMetrics?: string[];
  backend?: string[]; datasets?: Dataset[]; configFile?: string; files?: string[]; remoteConfigFile?: string;
  multimodalGeneration?: MultimodalGeneration;
  multimodalManifest?: string;
  multimodalAction?: "prepare" | "validate" | "run";
  concurrency?: number[]; dataCount?: number[]; requestRate?: number; warmups?: number; maxOutputTokens?: number;
  stream?: boolean; pressureSeconds?: number; speculativeDecoding?: boolean; generationParams?: Record<string, JsonValue>;
  summarizer?: string; options?: Record<string, JsonValue>;
};

export function nativeBatchSize(args: readonly string[]): number | undefined {
  const index = args.findLastIndex(arg => arg === "--batch-size" || arg.startsWith("--batch-size="));
  const token = args[index];
  if (!token) return undefined;
  const separate = token === "--batch-size";
  const value = separate ? args[index + 1] : token.slice("--batch-size=".length);
  const next = args[index + (separate ? 2 : 1)];
  if (!value || !/^[1-9][0-9]*$/u.test(value) || (next && !next.startsWith("-"))) return undefined;
  const size = Number(value);
  return Number.isSafeInteger(size) ? size : undefined;
}

export function diagnosticRequestCount(native: NativeConfig): number {
  const batch = native.concurrency?.[0] ?? nativeBatchSize(native.nativeArgs ?? []) ?? 1;
  return Math.min(native.dataCount?.[0] ?? Infinity, native.serviceProfiler?.traceCount ?? batch);
}

export function* concurrencyPoints(config: NativeConfig) {
  if (!config.concurrency) {
    yield { batch: null, native: config };
    return;
  }
  for (const batch of new Set(config.concurrency)) {
    const indices = config.concurrency.flatMap((value, index) => value === batch ? [index] : []);
    const counts = config.dataCount;
    yield { batch, native: { ...config, concurrency: indices.map(() => batch),
      ...(counts && { dataCount: indices.map(index => counts[index]!) }) } };
  }
}

export function diagnosticWindow(native: NativeConfig, count: number): NativeConfig {
  const { pressureSeconds, options, ...settings } = native;
  return { ...settings, dataCount: [count], warmups: 0,
    ...(options && { options: Object.fromEntries(Object.entries(options).filter(([key]) => !["pressure", "pressure-time"].includes(key))) }) };
}

function list(value: unknown, field: string): unknown[] {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) throw new TypeError(`${field} cannot be empty`);
  return items;
}

function taskName(value: unknown, field: string): string {
  const name = expectNonEmptyString(value, field);
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?$/u.test(name))
    throw new TypeError(`${field} must be an AISBench task name`);
  return name;
}

function jsonValue(value: unknown, field: string): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(item => jsonValue(item, field));
  return jsonObject(value, field);
}
function jsonObject(value: unknown, field: string): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(expectRecord(value, field)).map(([key, item]) => {
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new TypeError(`Invalid key in ${field}`);
    return [key, jsonValue(item, field)];
  }));
}

function dataset(value: unknown): Dataset {
  const item = typeof value === "string" ? { name: value } : expectRecord(value, "datasets[]");
  rejectUnknown(item, ["name", "config", "abbr"], "datasets[]");
  return { name: taskName(item.name, "datasets[].name"),
    ...(item.abbr === undefined ? {} : { abbr: expectNonEmptyString(item.abbr, "datasets[].abbr") }),
    ...(item.config === undefined ? {} : { config: jsonObject(item.config, "datasets[].config") }) };
}

function localFile(value: unknown): string {
  const path = expectNonEmptyString(value, "configFile/files").replaceAll("\\", "/");
  if (/[:\x00-\x1f]/u.test(path) || posix.isAbsolute(path) || path.split("/").includes("..") || !path.endsWith(".py"))
    throw new TypeError("configFile/files require relative .py paths below the experiment directory");
  return posix.normalize(path);
}

const owned = new Set(["help", "models", "datasets", "path", "model-name", "mode", "work-dir", "config-dir", "reuse", "dry-run",
  "search", "endpoint", "model", "api-base", "agent-api-key", "api-key", "host-ip", "host-port", "url", "batch-size", "num-prompts", "request-rate", "num-warmups", "max-out-len", "stream", "summarizer"]);

function remotePath(value: unknown, field: string): string {
  const path = expectNonEmptyString(value, field);
  if (!posix.isAbsolute(path) || /[\r\n\0]/u.test(path) || path.split("/").includes(".."))
    throw new TypeError(`${field} must be an absolute remote path`);
  return path;
}

function parseMultimodalGeneration(value: unknown): MultimodalGeneration {
  const v = expectRecord(value, "multimodalGeneration");
  rejectUnknown(v, ["imageScenario", "textTokens", "outputTokens", "mmmuParquetDir", "corpusPath", "outputDirectory"], "multimodalGeneration");
  const imageScenario = list(v.imageScenario === undefined ? "single_1080p" : v.imageScenario, "imageScenario").map(item => {
    if (item !== "single_1080p" && item !== "multi_720p_5")
      throw new TypeError("multimodalGeneration.imageScenario requires single_1080p or multi_720p_5");
    return item;
  });
  if (new Set(imageScenario).size !== imageScenario.length) throw new TypeError("Duplicate imageScenario");
  return { imageScenario, textTokens: expectPositiveInteger(v.textTokens, "multimodalGeneration.textTokens"),
    ...(v.outputTokens === undefined ? {} : { outputTokens: expectPositiveInteger(v.outputTokens, "multimodalGeneration.outputTokens") }),
    mmmuParquetDir: remotePath(v.mmmuParquetDir, "multimodalGeneration.mmmuParquetDir"),
    ...(v.outputDirectory === undefined ? {} : { outputDirectory: v.outputDirectory === ".evaluator-prepared" ? v.outputDirectory : remotePath(v.outputDirectory, "multimodalGeneration.outputDirectory") }),
    ...(v.corpusPath === undefined ? {} : { corpusPath: remotePath(v.corpusPath, "multimodalGeneration.corpusPath") }) };
}

function fixedLengthDataset(config: Record<string, unknown>): Record<string, unknown> {
  const { datasets, datasetInputTokens, fixedLengthWarmups, maxOutputTokens, stream, requestRate, ...settings } = config;
  if (datasets !== "gsm8k_gen")
    throw new TypeError("benchmark.workload.inputTokens requires dataset: gsm8k_gen; omit inputTokens to use the native dataset template");
  if (settings.backend !== undefined)
    throw new TypeError("benchmark.workload.inputTokens selects the GSM8K Completions backend; omit benchmark.workload.backend or use the native dataset without inputTokens");
  rejectUnknown(settings, ["concurrency", "dataCount", "measurementMode", "profiling", "serviceProfiler", "engineMetrics"], "Fixed-length GSM8K config");
  if (stream !== undefined && typeof stream !== "boolean") throw new TypeError("benchmark.workload.stream must be boolean");
  return { ...settings, syntheticText: true, syntheticWorkload: {
    dataset: "gsm8k", inputLength: expectPositiveInteger(datasetInputTokens, "benchmark.workload.inputTokens"),
    ...(maxOutputTokens === undefined ? {} : { outputLength: expectPositiveInteger(maxOutputTokens, "benchmark.workload.outputTokens") }),
    testType: stream === false ? "text" : "stream", requestRate, warmups: fixedLengthWarmups,
  } };
}

export function parseNativeConfig(value: unknown): NativeConfig {
  const config = expectRecord(value, "aisbench native config");
  if (config.fixedLengthWarmups !== undefined && config.datasetInputTokens === undefined)
    throw new TypeError("benchmark.workload.warmups requires inputTokens for a fixed-length dataset; use benchmark.config.warmups for native datasets");
  const v = config.datasetInputTokens === undefined ? config : fixedLengthDataset(config);
  rejectUnknown(v, ["backend", "datasets", "configFile", "files", "remoteConfigFile", "concurrency", "dataCount", "requestRate",
    "warmups", "maxOutputTokens", "stream", "pressureSeconds", "speculativeDecoding", "generationParams", "summarizer", "options",
    "multimodalGeneration", "multimodalManifest", "multimodalAction", "profiling", "engineMetrics", "measurementMode", "serviceProfiler", "nativeArgs", "nativeConcurrency", "syntheticText", "syntheticWorkload"], "aisbench native config");
  // Older native YAML used SGLang's output_dir protocol and always ran a formal pass first.
  // Translate it at the input boundary, before building any tasks or remote commands.
  const legacy = v.measurementMode === undefined && v.profiling !== undefined;
  const mode = legacy ? "all" : v.measurementMode;
  const result: NativeConfig = {};
  if (v.nativeArgs !== undefined) result.nativeArgs = nativeArguments(v.nativeArgs, aisbenchManagedArgs);
  if (v.nativeConcurrency === true) {
    if (v.concurrency !== undefined) throw new TypeError("Native concurrency conflicts with benchmark.concurrency");
    result.nativeConcurrency = true;
  }
  if (v.syntheticText === true) {
    result.syntheticText = true;
    const workload = expectRecord(v.syntheticWorkload ?? {}, "syntheticWorkload");
    const shared = workload.prefixCache && expectRecord(workload.prefixCache, "prefixCache").enabled;
    result.syntheticWorkload = parseWorkload({ dataset: shared ? "gsm8k" : "synthetic", ...workload });
  }
  if (mode !== undefined) {
    if (mode !== "performance" && mode !== "profiling" && mode !== "all") throw new TypeError("Invalid AISBench collect");
    result.measurementMode = mode;
    if (mode !== "performance") {
      if (legacy) {
        const { requestsPerPoint, ...profile } = expectRecord(v.profiling, "profiling");
        if (v.serviceProfiler !== undefined || (requestsPerPoint !== undefined && profile.traceCount !== undefined))
          throw new TypeError("Conflicting profiling settings; use benchmark.collect and target.profiling.traceCount");
        if (v.warmups !== undefined && v.warmups !== 1)
          throw new TypeError("The shared profiler uses one diagnostic warmup. Set benchmark.collect explicitly to use warmups for the formal pass");
        result.serviceProfiler = parseServiceProfile({ provider: "sglang", ...profile,
          ...(requestsPerPoint === undefined ? {} : { traceCount: requestsPerPoint }) }, "vllm");
      } else result.serviceProfiler = parseServiceProfile(v.serviceProfiler ?? v.profiling, "vllm");
      if (result.nativeArgs?.some(arg => ["--pressure", "--pressure-time"].includes(arg.split("=")[0]!)))
        throw new TypeError("Native pressure mode cannot guarantee a bounded profiling window");
      if (v.configFile || v.remoteConfigFile) throw new TypeError("Cannot confirm profiler service binding for an opaque native config file; use native --models/--datasets or workload.type: dataset");
      if (result.nativeConcurrency && !nativeBatchSize(result.nativeArgs ?? []))
        throw new TypeError("Specify a single known concurrency for bounded profiling of native args");
    }
  }
  const multimodal = v.multimodalGeneration !== undefined || v.multimodalManifest !== undefined;
  if (multimodal) {
    if (v.datasets !== undefined || v.configFile !== undefined || v.remoteConfigFile !== undefined)
      throw new TypeError("Choose one multimodal source or an existing dataset/config file");
    if (v.multimodalGeneration !== undefined && v.multimodalManifest !== undefined)
      throw new TypeError("Choose multimodalGeneration or multimodalManifest");
    if (v.multimodalGeneration !== undefined) result.multimodalGeneration = parseMultimodalGeneration(v.multimodalGeneration);
    else result.multimodalManifest = remotePath(v.multimodalManifest, "multimodalManifest");
  }
  if (v.multimodalAction !== undefined) {
    const action = v.multimodalAction;
    if (!multimodal || (action !== "prepare" && action !== "validate" && action !== "run"))
      throw new TypeError("multimodalAction requires a multimodal source and prepare, validate or run");
    if (v.multimodalAction === "prepare" && !result.multimodalGeneration?.outputDirectory)
      throw new TypeError("prepare requires multimodalGeneration.outputDirectory");
    if (v.multimodalAction === "validate" && !result.multimodalManifest)
      throw new TypeError("validate requires multimodalManifest");
    result.multimodalAction = action;
  }
  if (v.configFile !== undefined || v.remoteConfigFile !== undefined) {
    if (v.backend !== undefined || v.datasets !== undefined || (v.configFile !== undefined && v.remoteConfigFile !== undefined))
      throw new TypeError("Choose backend/datasets, configFile, or remoteConfigFile");
    if (v.configFile !== undefined) result.configFile = localFile(v.configFile);
    else result.remoteConfigFile = remotePath(v.remoteConfigFile, "remoteConfigFile");
  } else if (!result.nativeArgs && !result.syntheticText) {
    if (v.backend !== undefined || !["prepare", "validate"].includes(result.multimodalAction ?? "run")) {
      const defaultBackend = result.measurementMode ? (v.stream === false ? "vllm_api_general_chat" : "vllm_api_stream_chat")
        : multimodal ? "vllm_api_general_chat" : undefined;
      result.backend = list(v.backend ?? defaultBackend, "backend").map(name => taskName(name, "backend"));
    }
    if (!multimodal) result.datasets = list(v.datasets, "datasets").map(dataset);
  }
  if (v.files !== undefined) {
    if (!result.configFile || !Array.isArray(v.files)) throw new TypeError("files must be a list accompanying configFile");
    result.files = v.files.map(localFile);
    const names = [result.configFile, ...result.files];
    if (new Set(names).size !== names.length) throw new TypeError("Duplicate configFile/files entry");
  }
  for (const field of ["concurrency", "dataCount"] as const) {
    if (v[field] !== undefined) result[field] = list(v[field], field).map(item => expectPositiveInteger(item, field));
  }
  if (legacy && !result.concurrency) result.concurrency = [1];
  const count = result.concurrency?.length ?? 1;
  if (result.dataCount && result.dataCount.length !== count) {
    if (Array.isArray(v.dataCount)) throw new TypeError("dataCount list length must match concurrency");
    result.dataCount = Array<number>(count).fill(expectPositiveInteger(v.dataCount, "dataCount"));
  }
  for (const field of ["warmups", "requestRate"] as const) {
    const n = v[field];
    if (n === undefined) continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || (field === "warmups" && !Number.isSafeInteger(n))) throw new TypeError(`Invalid ${field}`);
    result[field] = n;
  }
  for (const field of ["stream", "speculativeDecoding"] as const) {
    if (v[field] === undefined) continue;
    if (typeof v[field] !== "boolean") throw new TypeError(`${field} must be boolean`);
    result[field] = v[field];
  }
  if (v.pressureSeconds !== undefined) {
    result.pressureSeconds = expectPositiveInteger(v.pressureSeconds, "pressureSeconds");
    if (result.pressureSeconds > 86400) throw new TypeError("pressureSeconds must be at most 86400");
  }
  if (v.maxOutputTokens !== undefined) result.maxOutputTokens = expectPositiveInteger(v.maxOutputTokens, "maxOutputTokens");
  if (result.multimodalGeneration) {
    if (!result.dataCount) throw new TypeError("multimodalGeneration requires a positive dataCount");
    result.maxOutputTokens ??= result.multimodalGeneration.outputTokens ?? 256;
  }
  if (v.summarizer !== undefined) {
    if (!result.backend) throw new TypeError("Set the summarizer in the selected config file");
    result.summarizer = taskName(v.summarizer, "summarizer");
  }
  if (v.generationParams !== undefined) {
    result.generationParams = jsonObject(v.generationParams, "generationParams");
    if (Object.hasOwn(result.generationParams, "stream")) throw new TypeError("Set stream at benchmark.config.stream");
  }
  if (v.options !== undefined) {
    result.options = jsonObject(v.options, "options");
    if (multimodal && result.options["dataset-abbr"] !== undefined)
      expectNonEmptyString(result.options["dataset-abbr"], "options.dataset-abbr");
    for (const [key, item] of Object.entries(result.options)) {
      const canonical = key.replace(/^no-/u, "");
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(key) || owned.has(canonical) || canonical.startsWith("agentx-") ||
          (v.pressureSeconds !== undefined && ["pressure", "pressure-time"].includes(canonical)) ||
          (v.generationParams !== undefined && canonical === "generation-kwargs") ||
          (v.speculativeDecoding !== undefined && canonical === "spec-decode"))
        throw new TypeError(`options.${key} conflicts with a managed parameter or is invalid`);
      if (key.startsWith("no-") && Object.hasOwn(result.options, canonical)) throw new TypeError(`Conflicting options.${key} and options.${canonical}`);
      if (item === null || (Array.isArray(item) && item.length === 0)) throw new TypeError(`options.${key} requires a value`);
    }
  }
  if (result.serviceProfiler && ["prepare", "validate"].includes(result.multimodalAction ?? "run"))
    throw new TypeError("Service profiling requires a measurement workload");
  if (legacy && result.dataCount?.some(n => n < (result.serviceProfiler?.traceCount ?? 1)))
    throw new TypeError("profiling.requestsPerPoint exceeds dataCount");
  if (v.engineMetrics !== undefined) {
    if ((!result.measurementMode && !result.backend) || ["prepare", "validate"].includes(result.multimodalAction ?? "run"))
      throw new TypeError("Service metrics require a measurement workload with a bound service");
    if (!Array.isArray(v.engineMetrics) || !v.engineMetrics.length ||
        !v.engineMetrics.every((m): m is string => typeof m === "string" && /^[a-zA-Z_:][a-zA-Z0-9_:]*$/u.test(m)) ||
        new Set(v.engineMetrics).size !== v.engineMetrics.length)
      throw new TypeError("engineMetrics must list distinct Prometheus metric names");
    result.engineMetrics = v.engineMetrics;
  }
  return result;
}
