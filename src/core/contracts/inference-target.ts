type Fields = Record<string, unknown>;

/** Pure binding from an inference target to the selected solver's execution settings. */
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
    solverConfig: Fields;
    solverName?: string;
    benchmarkDefaults?: Fields;
    performanceDefaults?: Fields;
  };
};
