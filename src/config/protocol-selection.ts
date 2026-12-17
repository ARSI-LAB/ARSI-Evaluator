import { expectNonEmptyString, expectRecord, parseProtocol, rejectUnknown } from "../core/validation/input.js";
import { profileChain, type ConfigProfile, type ConfigCatalog, type ProtocolInput } from "./profile-schema.js";

export function selectBenchmarkProtocol(name: string, value: unknown, profiles: readonly ConfigProfile[]) {
  const chain = profiles.some(p => p.role === "benchmark" && p.id === name) ? profileChain(profiles, "benchmark", name) : [];
  const expected = chain.findLast(p => p.protocol)?.protocol;
  const supported = chain.findLast(p => p.protocols)?.protocols ?? (expected ? [expected] : undefined);
  if (expected && !supported?.includes(expected)) throw new TypeError("Default protocol must be supported by " + name);
  if (value === undefined && !expected) throw new TypeError("Benchmark " + name + " has no default protocol. Set protocol in the experiment or benchmark profile.");
  const protocol = parseProtocol(value === undefined ? expected : value);
  if (supported && !supported.includes(protocol))
    throw new TypeError("benchmark " + name + " requires protocol: " + supported.join(" or ") + " (selected " + protocol + ")");
  return { chain, protocol };
}

export function validateExperiment(source: Record<string, unknown>, profiles: ConfigCatalog) {
  rejectUnknown(source, ["protocol", "evaluation", "hardware", "deployment", "gateways", "services", "benchmark", "environment", "scheduler",
    "store", "metrics", "reporter", "run", "output"], "configuration");
  const benchmark = typeof source.benchmark === "string" ? { name: source.benchmark } : expectRecord(source.benchmark, "benchmark");
  rejectUnknown(benchmark, ["name", "config", "version", "scenario"], "benchmark");
  const name = expectNonEmptyString(benchmark.name, "benchmark.name");
  const evaluation = expectRecord(source.evaluation ?? {}, "evaluation");
  const { protocol, chain } = selectBenchmarkProtocol(name, source.protocol, profiles.profiles);
  const definition = profiles.protocols.get(protocol);
  if (!definition) throw new TypeError("Unregistered evaluation protocol " + protocol);
  const input: ProtocolInput = { source: { ...source, protocol }, benchmark, evaluation, chain, profiles };
  return { definition, input };
}

export function normalizeExperiment({ definition, input }: ReturnType<typeof validateExperiment>) {
  const { evaluation: _evaluation, ...source } = input.source;
  const normalized = definition.normalize?.(input) ?? { components: input.evaluation };
  const components = normalized.components ?? {};
  rejectUnknown(components, Object.keys(definition.slots), "evaluation");
  return {
    source: { ...source, components, ...(normalized.protocolOptions && { protocolOptions: normalized.protocolOptions }), ...(normalized.benchmark && { benchmark: normalized.benchmark }),
      ...(normalized.services && { services: normalized.services }) },
    origins: normalized.origins ?? {}, document: normalized.document,
  };
}
