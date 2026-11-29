import { parseEffectiveConfig } from "../../../src/config/effective.js";
import { resolveInput } from "../../../src/config/resolve.js";
import type { UserConfig } from "../../../src/config/user-schema.js";
import type { ResolvedProfiles } from "../../../src/config/profile-schema.js";
import type { CliOverrides, EffectiveConfig } from "../../../src/core/contracts/config.js";
import { expectRecord } from "../../../src/core/validation/input.js";

export function benchmarkConfig(configPath: string, userConfig: UserConfig, profiles: ResolvedProfiles, overrides: CliOverrides = {}): EffectiveConfig {
  const { source } = resolveInput(configPath, userConfig, profiles, overrides);
  const services = Object.fromEntries(Object.entries(expectRecord(source.services, "services")).map(([name, value]) => {
    const { apiKey: _key, apiKeyEnv: _env, ...model } = expectRecord(value, `services.${name}`);
    return [name, model];
  }));
  return parseEffectiveConfig({ ...source, services });
}
