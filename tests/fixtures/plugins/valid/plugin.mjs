const fixtureState = () => globalThis.__t02FixtureState ??= {
  created: [], disposed: [], factoryInputs: [],
};

const validators = Object.fromEntries([
  "benchmark", "environment", "solver", "metrics", "reporter", "store", "scheduler",
].map(role => [role, config => {
  if (!config || config.marker !== role) {
    throw new TypeError(`${role} config marker must equal ${role}`);
  }
  return config;
}]));

function factory(role, value) {
  return (config, runtime) => {
    const state = fixtureState();
    state.created.push(role);
    state.factoryInputs.push({
      role,
      config,
      auth: runtime.services?.[runtime.serviceName]?.auth.value ?? null,
      configDirectory: runtime.configDirectory ?? null,
      resolvedPath: role === "benchmark" && typeof runtime.resolvePath === "function"
        ? runtime.resolvePath(config.cacheDir)
        : null,
    });
    return value;
  };
}

export const inject = ["evaluator"];

export function apply(ctx) {
  ctx.effect(() => () => fixtureState().disposed.push("fixture-seven-roles"));
  ctx.evaluator.register("benchmark", "fixture-benchmark", validators.benchmark,
    factory("benchmark", { async verify() { throw new Error("Assembly fixture only"); } }));
  ctx.evaluator.register("environment", "fixture-environment", validators.environment,
    factory("environment", {}));
  ctx.evaluator.registerComponent({ id: "harness.solver@1", accepts: value => typeof value?.solve === "function" }, "fixture-solver", validators.solver,
    factory("solver", { requirements: () => [], async solve() {} }));
  ctx.evaluator.register("metrics", "fixture-metrics", validators.metrics,
    factory("metrics", { name: "fixture-metrics", async compute() { return { value: null, files: [] }; } }));
  ctx.evaluator.register("reporter", "fixture-reporter", validators.reporter,
    factory("reporter", { async render() { return "fixture"; } }));
  ctx.evaluator.register("store", "fixture-store", validators.store,
    factory("store", {}));
  ctx.evaluator.register("scheduler", "fixture-scheduler", validators.scheduler,
    factory("scheduler", {}));
}
