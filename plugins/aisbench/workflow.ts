import type { Context } from "@deepseek-ai/cordis";
import { archiveMeasurements, jsonPort, measurementPort, measurementWorkspace, requireMeasurementTarget, saveMeasurements, workflowObject } from "arsi-evaluator";
import { bundleDigest } from "./ssh/bundle.js";
import { parseAisbenchSshConfig, parseWorkload } from "./config.js";
import { runAisbench } from "./solver.js";

export function registerAisbenchWorkflow(ctx: Context) {
  ctx.evaluator.registerStep({ type: "aisbench.measure", apiVersion: 1, version: "1", effects: "external-write",
    inputs: { workload: { ...jsonPort(), validate: value => workflowObject(parseWorkload(value)) } }, outputs: { measurements: measurementPort() },
    resources: { target: { capability: "measurement.target/v1" } },
    validateConfig(value) { parseAisbenchSshConfig(value); return workflowObject(value); },
    async execute(inputs, config, context) {
      const settings = parseAisbenchSshConfig(config), workload = parseWorkload(inputs.workload);
      const ssh = settings.remote.ssh;
      if (ssh.identityFile) ssh.identityFile = context.runtime.resolvePath(ssh.identityFile);
      const binding = requireMeasurementTarget(context.resource("target"));
      return measurementWorkspace(async paths => {
        const digest = await bundleDigest();
        const key = { runId: context.runId, taskId: context.path, attemptId: context.attemptId };
        let completed = false;
        try {
          const result = await runAisbench(settings, binding, workload, digest, { paths, key, signal: context.signal,
            activity: event => context.log(event.message ?? event.lines?.join("\n") ?? "AISBench") });
          const artifacts = await archiveMeasurements(paths.artifacts, context);
          const points = result.rows.map((values, index) => workflowObject({ conditions: { workload, model: binding.model.name,
            endpoint: binding.model.endpoint, row: index, aisbenchVersion: result.aisbenchVersion, bundleDigest: digest }, values, artifacts }));
          const measurements = await saveMeasurements(points, context);
          completed = true;
          return { measurements };
        } finally {
          if (!completed) await archiveMeasurements(paths.artifacts, context, false);
          await archiveMeasurements(paths.agent, context, completed);
        }
      });
    },
  });
  ctx.evaluator.registerWorkflow({ type: "aisbench.loadtest", version: "1", apiVersion: 1, editable: true,
    example: { target: { model: "your-model", endpoint: "http://127.0.0.1:8000/v1", apiKeyEnv: "MODEL_API_KEY" },
      workload: { dataCount: 160, concurrency: 16 }, runner: { remote: { ssh: { host: "benchmark-server", user: "benchmark" },
        pythonExecutable: "/opt/conda/envs/aisbench/bin/python", aisbenchWorkPath: "/opt/benchmark", aisbenchVersion: "0.0.1",
        workRoot: "/data/evaluator/aisbench" }, tokenizerPath: "/data/tokenizers/model" } },
    expand(parameters) {
      return { output: { directory: "./results/aisbench" }, resources: {
        target: { use: "measurement.target", scope: "worker", config: parameters.target } },
        workflow: { steps: [{ id: "measure", use: "aisbench.measure", resources: { target: "target" },
          config: parameters.runner, inputs: { workload: { value: parameters.workload } } },
          { id: "summary", use: "measurement.summary", config: { fields: ["/qps"] } }] } };
    },
  });
}
