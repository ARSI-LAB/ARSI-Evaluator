import { normalizeExperiment, validateExperiment } from "./protocol-selection.js";
import { resolveConfig as resolveBoundConfig } from "./resolve.js";
import { parseUserConfig as parseBoundConfig, type UserConfig as BoundConfig } from "./user-schema.js";
import type { ResolvedProfiles } from "./profile-schema.js";
import type { CliOverrides } from "../core/contracts/config.js";
import { expectRecord, rejectUnknown } from "../core/validation/input.js";

export type UserConfig = Omit<BoundConfig, "services" | "components" | "protocolOptions"> & {
  services?: BoundConfig["services"];
  evaluation?: Record<string, unknown>;
};

/** Structural validation. Domain validation uses the registered provider during resolution. */
export function parseUserConfig(value: unknown): UserConfig {
  const { evaluation, ...source } = expectRecord(value, "configuration");
  rejectUnknown(source, ["protocol", "hardware", "deployment", "gateways", "services", "benchmark", "environment", "scheduler",
    "store", "metrics", "reporter", "run", "output"], "configuration");
  const { services, components: _components, protocolOptions: _options, ...config } = parseBoundConfig(source);
  return { ...config, ...(source.services === undefined ? {} : { services }),
    ...(evaluation === undefined ? {} : { evaluation: structuredClone(expectRecord(evaluation, "evaluation")) }) };
}

/** Inline documents only. Named references require the asynchronous loader. */
export function resolveConfig(path: string, config: UserConfig, profiles: ResolvedProfiles, overrides: CliOverrides = {}) {
  const { source } = normalizeExperiment(validateExperiment(structuredClone(config), profiles));
  return resolveBoundConfig(path, parseBoundConfig(source), profiles, overrides);
}
