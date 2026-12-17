const fixtureState = () => globalThis.__t02FixtureState ??= {
  created: [], disposed: [], factoryInputs: [],
};

export const inject = ["evaluator"];

export function apply(ctx) {
  ctx.effect(() => () => fixtureState().disposed.push("factory-failing"));
  const register = (role, name, factory) =>
    ctx.evaluator.register(role, name, config => config, factory);
  register("benchmark", "fixture-benchmark", () => {
    fixtureState().created.push("benchmark");
    return { async verify() { throw new Error("Assembly fixture only"); } };
  });
  register("environment", "fixture-environment", () => {
    throw new Error("fixture environment factory failed");
  });
  ctx.evaluator.registerComponent({ id: "harness.solver@1", accepts: value => typeof value?.solve === "function" }, "fixture-solver", value => value, () => ({ requirements: () => [], async solve() {} }));
  register("metrics", "fixture-metrics", () => ({ name: "fixture-metrics", async compute() { return { value: null, files: [] }; } }));
  register("reporter", "fixture-reporter", () => ({ async render() { return "fixture"; } }));
  register("store", "fixture-store", () => ({}));
  register("scheduler", "fixture-scheduler", () => ({}));
}
