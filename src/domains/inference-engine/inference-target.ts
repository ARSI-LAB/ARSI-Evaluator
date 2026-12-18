type Fields = Record<string, unknown>;

/** Pure binding from an inference target to the selected driver's execution settings. */
export type InferenceTargetAdapter = {
  /** The plugin-owned section under target.load. Several implementations can share a section. */
  loadKey: string;
  engines?: readonly string[];
  defaultEngine?: string;
  profilingUnit?: string;
  bind(input: {
    settings: Fields;
    load: { ssh?: unknown; tokenizer?: unknown; data: Fields };
    service: Fields;
    workload: Fields;
    engine: string;
  }): {
    driverConfig: Fields;
    driverName?: string;
    benchmarkDefaults?: Fields;
    performanceDefaults?: Fields;
  };
};

export function assertTargetAdapter(value: unknown, name: string): asserts value is InferenceTargetAdapter {
  if (!value || typeof value !== "object" || !("loadKey" in value) || typeof value.loadKey !== "string" ||
      !/^[a-zA-Z][\w-]*$/u.test(value.loadKey) || ["ssh", "tokenizer", "data", "constructor"].includes(value.loadKey) ||
      !("bind" in value) || typeof value.bind !== "function" ||
      ("engines" in value && (!Array.isArray(value.engines) || !value.engines.every(item => typeof item === "string"))) ||
      ("defaultEngine" in value && typeof value.defaultEngine !== "string") ||
      ("profilingUnit" in value && typeof value.profilingUnit !== "string"))
    throw new TypeError("Invalid inference target adapter for " + name);
}
