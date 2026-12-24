import { assertJsonValue, parseProtocol, expectNonEmptyString, expectRecord, rejectUnknown } from "../core/validation/input.js";
import { type Selection, type ProtocolName } from "../core/contracts/config.js";
import type { BenchmarkSelection, UserConfig } from "./user-schema.js";

export type ProfileRole = string;
export type ProfileDefaults = Omit<Partial<UserConfig>, "benchmark"> & {
  benchmark?: string | Partial<BenchmarkSelection>;
};
export type ProfileLayer = {
  plugin?: Selection;
  defaults?: ProfileDefaults;
  metricAliases?: Record<string, Selection>;
};
export type ConfigProfile = ProfileLayer & {
  /** Benchmark fields written by init, including required deployment-specific inputs. */
  example?: { evaluation?: Record<string, unknown>; config?: Record<string, unknown> };
  protocol?: ProtocolName;
  protocols?: ProtocolName[];
  /** Opaque domain defaults and presets, interpreted only by the protocol. */
  evaluation?: Record<string, unknown>;
  id: string;
  role: ProfileRole;
  extends?: string;
  defaultVersion?: string;
  defaultScenario?: string;
  versions?: Record<string, ProfileLayer>;
  scenarios?: Record<string, ProfileLayer>;
};
export type ConfigCatalog = {
  readonly profiles: readonly ConfigProfile[];
  readonly nativeAdapters: readonly string[];
  readonly deployments: ReadonlyMap<string, (options: Record<string, unknown>, deployment: unknown, cleanupSeconds?: number) => unknown>;
  readonly protocols: ReadonlyMap<string, ProtocolConfiguration>;
  /** Pure component bindings, indexed by versioned contract and implementation name. */
  readonly bindings: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
};

export function benchmarkLayers(chain: readonly ConfigProfile[], version: string | undefined, scenario: string | undefined): { layer: ProfileLayer; origin: string }[] {
  return chain.flatMap(profile => [
    { layer: profile, origin: `profile ${profile.id}` },
    ...(version && profile.versions?.[version] ? [{ layer: profile.versions[version], origin: `profile ${profile.id}@${version}` }] : []),
    ...(scenario && profile.scenarios?.[scenario] ? [{ layer: profile.scenarios[scenario], origin: `profile ${profile.id}/${scenario}` }] : []),
  ]);
}

function layer(value: unknown, path: string): ProfileLayer {
  const record = expectRecord(value, path);
  rejectUnknown(record, ["plugin", "defaults", "metricAliases"], path);
  const result: ProfileLayer = {};
  if (record.plugin !== undefined) {
    const plugin = expectRecord(record.plugin, `${path}.plugin`);
    rejectUnknown(plugin, ["name", "config"], `${path}.plugin`);
    result.plugin = { name: expectNonEmptyString(plugin.name, `${path}.plugin.name`),
      config: plugin.config === undefined ? {} : expectRecord(plugin.config, `${path}.plugin.config`) };
  }
  if (record.defaults !== undefined) {
    const defaults = expectRecord(record.defaults, `${path}.defaults`);
    rejectUnknown(defaults, ["hardware", "benchmark", "protocolOptions", "components", "environment", "scheduler", "store", "reporter", "metrics", "run", "output"], `${path}.defaults`);
    // Defaults are partial user input; the complete merged input is checked before use.
    result.defaults = defaults;
  }
  if (record.metricAliases !== undefined) {
    result.metricAliases = {};
    for (const [name, selection] of Object.entries(expectRecord(record.metricAliases, `${path}.metricAliases`))) {
      const parsed = layer({ plugin: selection }, `${path}.metricAliases.${name}`).plugin;
      if (parsed) result.metricAliases[name] = parsed;
    }
  }
  return result;
}

export function parseConfigProfile(value: unknown): ConfigProfile {
  assertJsonValue(value, "profile");
  const record = expectRecord(value, "profile");
  rejectUnknown(record, ["id", "role", "extends", "plugin", "defaults", "metricAliases", "defaultVersion", "defaultScenario", "versions", "scenarios", "evaluation", "protocol", "protocols", "example"], "profile");
  if (typeof record.role !== "string" || !/^[a-z][a-z0-9-]*$/u.test(record.role)) throw new TypeError("profile.role must be a benchmark or component slot");
  const result: ConfigProfile = { id: expectNonEmptyString(record.id, "profile.id"), role: record.role,
    ...layer(Object.fromEntries(["plugin", "defaults", "metricAliases"].filter(key => record[key] !== undefined).map(key => [key, record[key]])), "profile") };
  for (const key of ["extends", "defaultVersion", "defaultScenario"] as const)
    if (record[key] !== undefined) result[key] = expectNonEmptyString(record[key], `profile.${key}`);
  if (record.protocols !== undefined) {
    if (!Array.isArray(record.protocols) || !record.protocols.length) throw new TypeError("profile.protocols must be nonempty");
    result.protocols = record.protocols.map(value => parseProtocol(expectNonEmptyString(value, "protocol")));
    if (new Set(result.protocols).size !== result.protocols.length) throw new TypeError("Duplicate protocol");
  }
  if (record.protocol !== undefined) result.protocol = parseProtocol(record.protocol);
  if (record.example !== undefined) {
    const example = expectRecord(record.example, "profile.example");
    rejectUnknown(example, ["evaluation", "config"], "profile.example");
    result.example = {};
    for (const key of ["evaluation", "config"] as const)
      if (example[key] !== undefined) result.example[key] = expectRecord(example[key], "profile.example." + key);
  }
  if (record.evaluation !== undefined) result.evaluation = expectRecord(record.evaluation, "profile.evaluation");
  for (const key of ["versions", "scenarios"] as const) {
    if (record[key] !== undefined) result[key] = Object.fromEntries(Object.entries(expectRecord(record[key], `profile.${key}`))
      .map(([id, item]) => [id, layer(item, `profile.${key}.${id}`)]));
  }
  return structuredClone(result);
}

export function profileChain(profiles: readonly ConfigProfile[], role: ProfileRole, id: string): ConfigProfile[] {
  const active = new Set<string>();
  const visit = (name: string): ConfigProfile[] => {
    if (active.has(name)) throw new TypeError(`profile inheritance cycle: ${[...active, name].join(" -> ")}`);
    const profile = profiles.find(item => item.role === role && item.id === name);
    if (!profile) throw new TypeError(`unknown ${role} profile: ${name}`);
    active.add(name);
    const parents = profile.extends === undefined ? [] : visit(profile.extends);
    active.delete(name);
    return [...parents, profile];
  };
  return visit(id);
}

export function validateProfiles(profiles: ConfigCatalog): void {
  const seen = new Set<string>();
  for (const profile of profiles.profiles) {
    const key = `${profile.role}:${profile.id}`;
    if (seen.has(key)) throw new TypeError(`duplicate profile registration: ${key}`);
    seen.add(key);
    const chain = profileChain(profiles.profiles, profile.role, profile.id);
    if (profile.evaluation) {
      const name = chain.findLast(item => item.protocol)?.protocol;
      const definition = name && profiles.protocols.get(name);
      if (!definition || !definition.validateProfile) throw new TypeError("No protocol validator for " + key + ".evaluation");
      definition.validateProfile(profile.evaluation);
    }
  }
}

export type ProtocolInput = {
  source: Record<string, unknown>;
  evaluation: Record<string, unknown>;
  benchmark: Record<string, unknown>;
  chain: ConfigProfile[];
  profiles: ConfigCatalog;
};

export type NormalizedEvaluation = {
  protocolOptions?: Record<string, import("../core/contracts/task.js").JsonValue>;
  components?: Record<string, unknown>;
  services?: Record<string, unknown>;
  benchmark?: Record<string, unknown>;
  origins?: Record<string, string>;
  /** Keep the domain's public document for export, including resolved named references. */
  document?: Record<string, unknown>;
};

export type ProtocolConfiguration = {
  validateServices?(context: { components: Record<string, import("./user-schema.js").PluginSelection>;
    service: string | undefined; user: UserConfig; services: Record<string, unknown> }): void;
  /** Optional benchmark.config keys that reference an authenticated service. */
  benchmarkServiceFields?: readonly string[];
  slots: import("../core/contracts/component.js").ComponentSlots;
  /** Check portable, credential-free domain options on the host and every worker. */
  validateOptions?(settings: Record<string, unknown>): void;
  validateProfile?(settings: Record<string, unknown>): void;
  inspect?(settings: Record<string, unknown>): Record<string, unknown>;
  validateResolved?(config: import("../core/contracts/config.js").EffectiveConfig, containsCredential: (value: string) => boolean): void;
  normalize?(input: ProtocolInput): NormalizedEvaluation;
  /** Resolve references in the user's document only. Never allocate execution resources. */
  resolveReferences?(input: ProtocolInput, context: { path: string; env: Record<string, string | undefined>;
    signal?: AbortSignal; network?: import("../core/contracts/network.js").NetworkSettings;
    expand(value: string, path: string): string }): Promise<Record<string, string>>;
  exportDocument?(document: Record<string, unknown>, config: import("../core/contracts/config.js").EffectiveConfig,
    overrides: import("../core/contracts/config.js").CliOverrides): void;
  example?(profile: ConfigProfile["example"]): Record<string, unknown>;
};

/** Options and components share one public evaluation mapping, so their keys must be disjoint. */
export function validateProtocolOptions(name: string, definition: ProtocolConfiguration | undefined, options: Record<string, unknown> | undefined): void {
  if (options === undefined) return;
  if (!definition?.validateOptions) throw new TypeError("Protocol does not define options: " + name);
  for (const field of Object.keys(options))
    if (Object.hasOwn(definition.slots, field)) throw new TypeError("Protocol option conflicts with component: " + field);
  definition.validateOptions(structuredClone(options));
}
