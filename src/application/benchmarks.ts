import { writeFile } from "node:fs/promises";
import { stringify } from "yaml";
import type { PluginRegistry } from "./plugins/open-registry.js";
import { profileChain, type ConfigCatalog } from "../config/profile-schema.js";
import { selectBenchmarkProtocol } from "../config/protocol-selection.js";
import { resolveInput } from "../config/resolve.js";
import type { UserConfig } from "../config/user-schema.js";
import { expectRecord } from "../core/validation/input.js";
import { isDeepStrictEqual } from "node:util";

const service = (prefix: string) => ({ model: `\${${prefix}_NAME}`, base_url: `\${${prefix}_ENDPOINT}`, api_key: `\${${prefix}_API_KEY}` });

function previewInput(registry: PluginRegistry, name: string, profiles: ConfigCatalog, version?: string): UserConfig & { protocol: string } {
  const { protocol } = selectBenchmarkProtocol(name, undefined, profiles.profiles);
  return { protocol, services: Object.values(registry.ctx.evaluator.protocol(protocol).components).some(s => s.service) ? { default: service("MODEL") } : {}, benchmark: { name, ...(version ? { version } : {}) } };
}

export function benchmarkNames(registry: PluginRegistry): string[] {
  return [...new Set([...registry.ctx.evaluator.entries().filter(item => item.role === "benchmark").map(item => item.name),
    ...registry.ctx.evaluator.configCatalog().profiles.filter(item => item.role === "benchmark").map(item => item.id)])].sort();
}

export function benchmarkList(registry: PluginRegistry) {
  const profiles = registry.ctx.evaluator.configCatalog();
  return benchmarkNames(registry).map(name => {
    const chain = profiles.profiles.some(item => item.role === "benchmark" && item.id === name) ? profileChain(profiles.profiles, "benchmark", name) : [];
    const versions = [...new Set(chain.flatMap(item => Object.keys(item.versions ?? {})))];
    const layers = Object.fromEntries(versions.map(version => [version,
      resolveInput(`${name}.yaml`, previewInput(registry, name, profiles, version), profiles).source]));
    const versionGroups: { version: string; aliases: string[] }[] = [];
    for (const version of versions) {
      const group = versionGroups.find(item => isDeepStrictEqual(layers[item.version], layers[version]));
      if (group) group.aliases.push(version);
      else versionGroups.push({ version, aliases: [] });
    }
    return { name, implementation: chain.map(item => item.plugin?.name).filter(item => item !== undefined).at(-1) ?? name,
      versions, versionGroups,
      defaultVersion: chain.map(item => item.defaultVersion).filter(item => item !== undefined).at(-1) ?? null,
      scenarios: [...new Set(chain.flatMap(item => Object.keys(item.scenarios ?? {})))],
      defaultScenario: chain.map(item => item.defaultScenario).filter(item => item !== undefined).at(-1) ?? null };
  });
}

export function formatBenchmarkTable(rows: ReturnType<typeof benchmarkList>): string {
  const cells = [["Benchmark", "Versions (aliases)", "Default", "Scenarios", "Default scenario", "Implementation"],
    ...rows.map(row => [row.name, row.versionGroups.map(group => group.version + (group.aliases.length ? ` (${group.aliases.join(", ")})` : "")).join(", ") || "undeclared",
      row.defaultVersion ?? "—", row.scenarios.join(", ") || "—", row.defaultScenario ?? "—", row.implementation])];
  const widths = (cells[0] ?? []).map((_, index) => Math.max(...cells.map(row => (row[index] ?? "").length)));
  return cells.map(row => row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join("  ").trimEnd()).join("\n");
}

export function benchmarkInfo(registry: PluginRegistry, name: string) {
  if (!benchmarkNames(registry).includes(name)) throw new TypeError(`Unknown benchmark: ${name}`);
  const profiles = registry.ctx.evaluator.configCatalog();
  const profile = profiles.profiles.find(item => item.role === "benchmark" && item.id === name);
  const chain = profile ? profileChain(profiles.profiles, "benchmark", name) : [];
  // Info has no experiment file; preview defaults using a file named after the benchmark.
  const input = previewInput(registry, name, profiles);
  const resolution = resolveInput(`${name}.yaml`, input, profiles);
  return { name, protocol: input.protocol, implementation: expectRecord(resolution.source.benchmark, "benchmark").name,
    evaluation: chain.flatMap(profile => profile.evaluation ? [profile.evaluation] : []),
    example: chain.findLast(profile => profile.example)?.example,
    versionDetails: Object.fromEntries([...new Set(chain.flatMap(item => Object.keys(item.versions ?? {})))].map(version => [version,
      resolveInput(`${name}.yaml`, previewInput(registry, name, profiles, version), profiles).source])),
    versions: [...new Set(chain.flatMap(item => Object.keys(item.versions ?? {})))],
    scenarios: [...new Set(chain.flatMap(item => Object.keys(item.scenarios ?? {})))],
    defaultVersion: chain.map(item => item.defaultVersion).filter(item => item !== undefined).at(-1) ?? null,
    defaultScenario: chain.map(item => item.defaultScenario).filter(item => item !== undefined).at(-1) ?? null,
    resolved: resolution.source, origins: resolution.origins };
}

export async function initializeExperiment(registry: PluginRegistry, name: string, path: string): Promise<void> {
  const info = benchmarkInfo(registry, name);
  const benchmark = expectRecord(info.resolved.benchmark, "benchmark");
  const settings = expectRecord(benchmark.config, "benchmark.config");
  const definition = registry.ctx.evaluator.protocol(info.protocol);
  const extra = definition.configuration.benchmarkServiceFields?.map(key => settings[key]) ?? [];
  const slots = Object.values(expectRecord(info.resolved.components, "components")).map(item => expectRecord(item, "component").service);
  const services: UserConfig["services"] = { default: service("MODEL") };
  for (const selected of [...extra, ...slots])
    if (typeof selected === "string" && selected !== "default" && selected !== "$default") services[selected] = service(selected.toUpperCase().replace(/-/g, "_"));
  const evaluation = definition.configuration.example?.(info.example) ?? info.example?.evaluation;
  const selection = info.example?.config ? { name, config: info.example.config } : name;
  const config = { protocol: info.protocol, benchmark: selection, ...(evaluation && { evaluation }),
    ...((extra.some(Boolean) || Object.values(definition.components).some(slot => slot.service === "required")) && { services }) };
  await writeFile(path, stringify(config), { flag: "wx", encoding: "utf8" });
}
