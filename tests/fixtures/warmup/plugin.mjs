export const inject = ["evaluator"];

const event = (name, value) => globalThis.__warmupEvent?.(name, value);
const forbidden = () => { throw new Error("Evaluation must not start during warmup"); };

export function apply(ctx) {
  const validate = value => value;
  ctx.effect(() => () => { event("dispose"); });
  ctx.evaluator.registerProfile({ role: "benchmark", id: "warmup-fixture", protocol: "harness" });
  ctx.evaluator.register("benchmark", "warmup-fixture", validate, () => {
    const benchmark = {
      async resolveSource() {
        event("source");
        return { source: "warmup-fixture", revision: "fixed", files: [], metadata: {} };
      },
      async *enumerate() {
        for (const id of ["a", "b", "c"]) yield { id, recordKey: id };
      },
      async prepare(ref) {
        return { id: ref.id, input: { id: ref.id, prompt: "Question" }, verification: null,
          solveEnv: { workdir: "/workspace", image: null, runtime: [], initialFiles: [] },
          verifyEnv: null, transfer: null };
      },
      async planRun(refs, source, signal) {
        return { units: await Promise.all(refs.map(ref => benchmark.prepare(ref, source, signal))),
          preparation: { defaultTimeoutSeconds: 10 }, policy: { version: "fixture", source: "test" } };
      },
      verify: forbidden,
    };
    return benchmark;
  });
  ctx.evaluator.registerComponent({ id: "harness.solver@1", accepts: value => typeof value?.solve === "function" }, "warmup-fixture", validate, () => ({
    requirements() { return []; },
    prepare: forbidden,
    solve: forbidden,
  }));
  ctx.evaluator.register("environment", "warmup-fixture", validate, options => ({
    supportsRuntimeInstallation: true,
    async materialize(spec, signal, _ready, _activity, context) {
      await event("materialize", context.unitId);
      signal.throwIfAborted();
      if (options.failTask === context.unitId) {
        const token = process.env.WARMUP_TEST_TOKEN ?? "";
        let cause = Object.assign(new Error(`registry denied ${token} https://user:password@registry.invalid/pkg?sig=private-query Bearer sensitive-credential`),
          { operation: "build", code: "DOCKER_DENIED" });
        for (let i = 0; i < (options.wrapDepth ?? 0); i++) {
          cause = new Error("building layer " + i + " " + ".".repeat(2500), { cause });
        }
        throw new Error(`Fixture preparation failed ${token}`, { cause });
      }
      return spec;
    },
    prepare: forbidden,
  }));
}
