import { validateExperiment } from "./experiment-mode.js";
import { expandInferenceTarget } from "./inference-target.js";
import { resolveConfig as resolveBoundConfig } from "./resolve.js";
import { parseUserConfig as parseBoundConfig, type UserConfig as BoundConfig, type BenchmarkSelection } from "./user-schema.js";
import type { ConfigProfile } from "./profile-schema.js";
import type { CliOverrides } from "../core/contracts/config.js";
import { expectNonEmptyString, expectRecord } from "../core/validation/input.js";

export type BenchmarkCollect = "performance" | "profiling" | "all";
export type ProfilingPreset = "full" | "timeline" | "compute" | "bandwidth" | "cache";
export type BenchmarkProfiling = {
  preset?: ProfilingPreset;
  traces?: number;
  requests?: number;
  exportTimeoutSeconds?: number;
};
export type InferenceService = {
  model?: string;
  base_url?: string;
  api_key?: string;
  api?: string;
  provider?: string;
  engine?: "vllm" | "sglang";
  ssh?: string;
  devices?: number[];
  traceDirectory?: string;
  samplerPython?: string;
  analysisPython?: string;
  telemetry?: Record<string, unknown>;
  nodeMetrics?: Record<string, unknown>;
  [key: string]: unknown;
};
export type InferenceTargetLoad = {
  ssh?: string | Record<string, unknown>;
  tokenizer?: unknown;
  agentx?: Record<string, unknown>;
  aisbench?: Record<string, unknown>;
  data?: Record<string, unknown>;
};
export type InferenceTarget = {
  service?: InferenceService;
  load?: InferenceTargetLoad;
};
export type PublicBenchmark = Omit<BenchmarkSelection, "collect"> & {
  collect?: BenchmarkCollect;
  profiling?: BenchmarkProfiling;
};
export type UserConfig = Omit<BoundConfig, "services" | "benchmark"> & {
  services?: BoundConfig["services"];
  target?: string | InferenceTarget;
  benchmark: string | PublicBenchmark;
};

export function parseUserConfig(value: unknown): UserConfig {
  const source = expectRecord(value, "configuration");
  validateExperiment(source);
  if (source.mode !== "infer-engine") {
    const { services, ...config } = parseBoundConfig(source);
    return (source.mode === "operator" ? config : { ...config, services }) as UserConfig;
  }
  const target = typeof source.target === "string" ? expectNonEmptyString(source.target, "target") : expectRecord(source.target, "target");
  const raw = expectRecord(source.benchmark, "benchmark");
  const { profiling, ...benchmark } = raw;
  const { target: _target, ...rest } = source;
  const { services: _services, benchmark: parsed, ...config } = parseBoundConfig({ ...rest, benchmark });
  return { ...config, target, benchmark: { ...(typeof parsed === "string" ? { name: parsed } : parsed),
    ...(profiling === undefined ? {} : { profiling: expectRecord(profiling, "benchmark.profiling") }) } } as UserConfig;
}

/** Resolve inline public configuration synchronously. Named targets require loadConfig's file lookup. */
export function resolveConfig(path: string, config: UserConfig, profiles: readonly ConfigProfile[], overrides: CliOverrides = {}) {
  const chain = validateExperiment(config, profiles);
  if (typeof config.target === "string") throw new TypeError("Use loadConfig to read a named target");
  const source = config.target ? expandInferenceTarget(config, config.target, chain) : config;
  return resolveBoundConfig(path, parseBoundConfig(source), profiles, overrides);
}
