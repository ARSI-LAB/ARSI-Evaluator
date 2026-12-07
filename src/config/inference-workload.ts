import { expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "../core/validation/input.js";
import type { ConfigProfile } from "./profile-schema.js";
import type { BenchmarkSelection } from "./user-schema.js";

export type WorkloadPreset = { scenario: string; fields: Record<string, string>; defaults: Record<string, unknown>; dataOnlyActions?: string[] };

export function workloadPresets(value: unknown): Record<string, WorkloadPreset> {
  return Object.fromEntries(Object.entries(expectRecord(value, "profile.workloads")).map(([type, raw]) => {
    const preset = expectRecord(raw, type);
    rejectUnknown(preset, ["scenario", "fields", "defaults", "dataOnlyActions"], "workloads." + type);
    const fields = Object.fromEntries(Object.entries(expectRecord(preset.fields ?? {}, "fields")).map(([key, dest]) => {
      const path = expectNonEmptyString(dest, key);
      if (!path.split(".").every(part => /^[a-z][a-zA-Z0-9]*$/u.test(part) && !["prototype","constructor"].includes(part))) throw new TypeError("Invalid workload mapping " + path);
      return [key, path];
    }));
    const actions = preset.dataOnlyActions;
    if (actions !== undefined && (!Array.isArray(actions) || !actions.length || !fields.action))
      throw new TypeError("workloads." + type + ".dataOnlyActions requires an action field and a nonempty list");
    return [type, { scenario: expectNonEmptyString(preset.scenario, "scenario"), fields, defaults: expectRecord(preset.defaults ?? {}, "defaults"),
      ...(Array.isArray(actions) ? { dataOnlyActions: actions.map(action => expectNonEmptyString(action, "dataOnlyActions")) } : {}) }];
  }));
}

export function expandWorkload(benchmark: BenchmarkSelection, chain: ConfigProfile[]): BenchmarkSelection {
  const { workload, collect, concurrency, ...selection } = benchmark;
  if (workload === undefined && collect === undefined && concurrency === undefined) return selection;
  const type = expectNonEmptyString(workload?.type, "benchmark.workload.type");
  const preset = chain.flatMap(p => p.workloads?.[type] ? [p.workloads[type]] : []).at(-1);
  if (!preset || !workload) throw new TypeError("Unknown benchmark.workload.type " + type + " for " + benchmark.name);
  rejectUnknown(workload, ["type", ...Object.keys(preset.fields)], "benchmark.workload");
  const config = structuredClone(selection.config ?? {});
  function set(path: string, value: unknown) {
    const keys = path.split(".");
    let parent = config;
    for (const key of keys.slice(0, -1)) {
      parent[key] ??= {};
      parent = expectRecord(parent[key], "benchmark.config." + key);
    }
    parent[keys.at(-1)!] = value;
  }
  if (type === "native" && !workload.file && !workload.remoteFile && !Array.isArray(workload.args)) throw new TypeError("benchmark.workload native requires args or file");
  for (const [key, value] of Object.entries(preset.defaults)) set(key, value);
  for (const [key, dest] of Object.entries(preset.fields)) if (workload[key] !== undefined) set(dest, workload[key]);
  if (concurrency !== undefined) {
    if (!Array.isArray(concurrency) || !concurrency.length || new Set(concurrency).size !== concurrency.length) throw new TypeError("benchmark.concurrency must list distinct positive integers");
    concurrency.forEach(n => expectPositiveInteger(n, "benchmark.concurrency"));
    config.concurrency = concurrency;
  }
  const dataOnly = preset.dataOnlyActions?.includes(String(workload.action));
  if (type !== "native" && concurrency === undefined && !dataOnly) config.concurrency ??= [1];
  if (type === "native" && concurrency === undefined) {
    config.nativeConcurrency = true;
  }
  if (dataOnly) {
    if (collect !== undefined || concurrency !== undefined) throw new TypeError("Data-only workloads cannot specify benchmark.collect or benchmark.concurrency");
  } else {
    const mode = collect ?? "performance";
    if (typeof mode !== "string" || !["performance", "profiling", "all"].includes(mode)) throw new TypeError("benchmark.collect must be performance, profiling or all");
    config.measurementMode = mode;
    if (mode === "performance" && config.profiling !== undefined) throw new TypeError("benchmark.collect: performance conflicts with benchmark.config.profiling");
  }
  return { ...selection, scenario: preset.scenario, config };
}
