import { networkSecrets } from "../config/network-schema.js";
import { readConfig, readSavedConfig, type ConfigReadOptions } from "../config/load.js";
import { openPluginRegistry, type PluginRegistry } from "./plugins/open-registry.js";
import type { LoadedConfig } from "../config/loaded.js";
import type { CliOverrides } from "../core/contracts/config.js";

type LoadOptions = Omit<ConfigReadOptions, "registry"> & { patchPath?: string; registry?: PluginRegistry };

async function withRegistry<T>(options: LoadOptions, read: (options: ConfigReadOptions) => Promise<T>, plugins?: CliOverrides["plugins"]): Promise<T> {
  const registry = options.registry ?? await openPluginRegistry(options.patchPath, { plugins: (plugins ?? []).map(plugin => plugin.id) });
  try {
    return await read({ ...options, registry: {
      validateDomain: config => { registry.ctx.evaluator.prepareDomain(config); },
      configCatalog: () => registry.ctx.evaluator.configCatalog(),
      validate: (role, selection) => { registry.ctx.evaluator.prepare(role, selection); },
    } });
  } finally { if (!options.registry) await registry.dispose(); }
}

export async function loadConfig(path: string, overrides: CliOverrides, env: Record<string, string | undefined>, options: LoadOptions = {}): Promise<LoadedConfig> {
  const registry = options.registry ?? await openPluginRegistry(options.patchPath, { plugins: (overrides.plugins ?? []).map(p => p.id) });
  try {
    const config = await withRegistry({ ...options, registry }, readOptions => readConfig(path, overrides, env, readOptions), overrides.plugins);
    const diagnostics = registry.ctx.evaluator.protocol(config.experiment.protocol).diagnostics;
    if (diagnostics) config.requirements = [diagnostics.requirements(config.experiment)];
    return config;
  } finally { if (!options.registry) await registry.dispose(); }
}

export function loadSavedConfig(path: string, env: Record<string, string | undefined>, options: LoadOptions = {}): Promise<LoadedConfig> {
  return withRegistry(options, readOptions => readSavedConfig(path, env, readOptions));
}

export function loadedConfigSecrets(config: LoadedConfig): string[] {
  return [...networkSecrets(config.network), ...Object.values(config.auths).map(auth => auth.value)];
}
