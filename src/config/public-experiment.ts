import { validateExperiment } from "./experiment-mode.js";
import { expandInferenceTarget } from "./inference-target.js";
import { resolveConfig as resolveBoundConfig } from "./resolve.js";
import { parseUserConfig as parseBoundConfig, type UserConfig as BoundConfig, type BenchmarkSelection } from "./user-schema.js";
import type { ResolvedProfiles } from "./profile-schema.js";
import type { CliOverrides } from "../core/contracts/config.js";
import { expectNonEmptyString, expectRecord } from "../core/validation/input.js";

type PublicBenchmark = BenchmarkSelection & { profiling?: Record<string, unknown> };
export type UserConfig = Omit<BoundConfig, "services" | "benchmark"> & {
  services?: BoundConfig["services"];
  target?: string | Record<string, unknown>;
  benchmark: string | PublicBenchmark;
};

export function parseUserConfig(value: unknown): UserConfig {
  const source = expectRecord(value, "configuration");
  validateExperiment(source);
  if (source.mode !== "infer-engine") {
    const { services, ...config } = parseBoundConfig(source);
    return source.mode === "operator" ? config : { ...config, services };
  }
  const target = typeof source.target === "string" ? expectNonEmptyString(source.target, "target") : expectRecord(source.target, "target");
  const raw = expectRecord(source.benchmark, "benchmark");
  const { profiling, ...benchmark } = raw;
  const { target: _target, ...rest } = source;
  const { services: _services, benchmark: parsed, ...config } = parseBoundConfig({ ...rest, benchmark });
  return { ...config, target, benchmark: { ...(typeof parsed === "string" ? { name: parsed } : parsed),
    ...(profiling === undefined ? {} : { profiling: expectRecord(profiling, "benchmark.profiling") }) } };
}

/** Resolve inline public configuration synchronously. Named targets require loadConfig's file lookup. */
export function resolveConfig(path: string, config: UserConfig, profiles: ResolvedProfiles, overrides: CliOverrides = {}) {
  const chain = validateExperiment(config, profiles);
  if (typeof config.target === "string") throw new TypeError("Use loadConfig to read a named target");
  const source = config.target ? expandInferenceTarget(config, config.target, chain, profiles) : config;
  return resolveBoundConfig(path, parseBoundConfig(source), profiles, overrides);
}
