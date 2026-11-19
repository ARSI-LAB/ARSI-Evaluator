import { jsonPort, measurementPort, saveMeasurements } from "arsi-evaluator";

export const inject = ["evaluator"];
export function apply(ctx) {
  ctx.evaluator.registerResource({ type: "fixture.sampler", version: "1", apiVersion: 1, resources: {},
    capabilities: ["measurement.collector/v1"], validateConfig: value => value,
    async create(config) {
      return { identity: {}, value: { async start(_conditions, context) {
        context.log("sampler started");
        return { async stop(signal) {
          signal.throwIfAborted();
          await context.artifacts.write("stopped.json", "{}", { mediaType: "application/json", protocol: "fixture.stopped/v1" });
          if (config.fail) throw new Error("no samples received");
          return config.empty ? {} : { counter: 33 };
        } };
      } } };
    },
  });
  ctx.evaluator.registerStep({ type: "fixture.pressure", apiVersion: 1, version: "1", effects: "read", measurementWindow: true,
    validateConfig: value => value, inputs: {}, outputs: { measurements: measurementPort() }, resources: {},
    async execute(_inputs, config, context) {
      const run = async () => {
        context.log("load entered");
        if (config.wait) await new Promise((_, reject) => {
          if (context.signal.aborted) reject(context.signal.reason);
          else context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
        });
        return [{ conditions: { device: 3 }, values: { throughput: 7, "future/counter": 19 } }];
      };
      const points = context.measure && !config.skipWindow ? (await context.measure({}, run)).value : await run();
      return { measurements: await saveMeasurements(points, context) };
    },
  });
  ctx.evaluator.registerStep({ type: "fixture.twoOutputs", apiVersion: 1, version: "1", effects: "pure", validateConfig: value => value,
    inputs: {}, outputs: { left: measurementPort(), right: measurementPort() }, resources: {}, async execute() { throw Error("inspect only"); } });
  ctx.evaluator.registerStep({ type: "fixture.analyze", apiVersion: 1, version: "1", effects: "pure", validateConfig: value => value,
    inputs: { evidence: measurementPort() }, outputs: { count: jsonPort() }, resources: {},
    async execute(inputs) { return { count: inputs.evidence.count }; } });
}
