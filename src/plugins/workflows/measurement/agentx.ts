import type { WorkflowObject } from "../../../core/contracts/workflow.js";
import type { Context } from "@deepseek-ai/cordis";
import { join } from "node:path";
import { AgentXBenchmark, parseAgentXConfig } from "../../benchmarks/inference-engine/agentx/agentx-benchmark.js";
import { AgentXMeasurement, parseAgentXReplayConfig } from "../../solvers/agentx-replay.js";
import { LocalEnvironment } from "../../environments/local/environment.js";
import { jsonPort, workflowObject } from "../../../core/workflow/values.js";
import { expectPositiveInteger, rejectUnknown } from "../../../core/validation/input.js";
import { requireMeasurementTarget } from "./target.js";
import { requireNetwork } from "../../resources/network-runtime.js";
import { archiveMeasurements, measurementPort, measurementWorkspace, saveMeasurements } from "./common.js";

export function registerAgentXMeasurement(ctx: Context) {
  ctx.evaluator.registerStep({ type: "agentx.replay", version: "1", apiVersion: 1, effects: "external-write", measurementWindow: true,
    inputs: { concurrency: jsonPort() }, outputs: { measurements: measurementPort(), revision: jsonPort() },
    resources: { target: { capability: "measurement.target/v1" }, network: { capability: "network.access/v1" } },
    validateConfig(value) {
      const config = workflowObject(value);
      rejectUnknown(config, ["workload", "runner"], "agentx.replay");
      const workload = workflowObject(config.workload ?? {});
      if ("concurrency" in workload || "hfToken" in workload) throw new TypeError("Use the concurrency input and execution-node dataset credentials");
      parseAgentXConfig(workload);
      const runner = parseAgentXReplayConfig(config.runner ?? {});
      if (runner.telemetry?.msprof) throw new TypeError("Attach measurement.msprof through collectors");
      return config;
    },
    async validateResume(outputs, config, context) {
      const workload = parseAgentXConfig(config.workload ?? {});
      if (workload.localPath) {
        const source = new AgentXBenchmark({ ...workload, localPath: context.runtime.resolvePath(workload.localPath),
          cacheDir: context.runtime.resolvePath(workload.cacheDir) }, "local");
        if ((await source.resolveSource(null, context.signal)).revision !== outputs.revision) throw new Error("AgentX corpus changed");
      }
    },
    async execute(inputs, config, context) {
      const concurrency = expectPositiveInteger(inputs.concurrency, "concurrency");
      const workload = parseAgentXConfig({ ...workflowObject(config.workload ?? {}), concurrency: [concurrency] });
      const network = requireNetwork(context.resource("network"));
      const target = requireMeasurementTarget(context.resource("target"));
      const benchmark = new AgentXBenchmark({ ...workload, cacheDir: context.runtime.resolvePath(workload.cacheDir),
        ...(workload.localPath ? { localPath: context.runtime.resolvePath(workload.localPath) } : {}) }, "local", undefined, network);
      const source = await benchmark.resolveSource(null, context.signal);
      const replay = new AgentXMeasurement(parseAgentXReplayConfig(config.runner ?? {}), {
        resolvePath: context.runtime.resolvePath, environmentName: "local", network }, target);
      const installation = await replay.runtimeInstallation?.(context.signal);
      const provenance = await replay.provenance(context.signal);
      const points = [];
      for await (const ref of benchmark.enumerate(source, context.signal)) {
        const task = await benchmark.prepare(ref, source, context.signal);
        const point = await measurementWorkspace(async paths => {
          const session = await new LocalEnvironment(undefined, undefined, network).prepare({ ...task.solveEnv,
            ...(installation ? { installation } : {}) }, paths, "solve", context.signal);
          let completed = false;
          try {
            const run = await replay.prepareMeasurement(session, context);
            const key = { runId: context.runId, taskId: ref.id, attemptId: context.attemptId };
            let collectors: WorkflowObject = {};
            const measureWindow = context.measure;
            const observed = await run(task.input, { paths, key, signal: context.signal,
              activity: event => context.log(event.message ?? event.lines?.join("\n") ?? "AgentX") },
              measureWindow && (async (measure, settings) => {
                const sample = await measureWindow({ ...settings, endpoint: target.model.endpoint }, measure);
                collectors = sample.collectors;
                return sample.value;
              }));
            const artifacts = await archiveMeasurements(join(session.workdir, "agentx-artifacts"), context);
            completed = true;
            return workflowObject({ conditions: { id: ref.id, workload: task.input.payload, model: target.model.name,
              endpoint: target.model.endpoint, provenance }, values: observed.raw, summary: observed.summary, collectors, artifacts });
          } finally {
            try { await archiveMeasurements(paths.agent, context, completed); }
            finally { await session.dispose(AbortSignal.timeout(30000)); }
          }
        });
        points.push(point);
      }
      return { measurements: await saveMeasurements(points, context), revision: source.revision };
    },
  });
  ctx.evaluator.registerWorkflow({ type: "agentx.loadtest", version: "1", apiVersion: 1, editable: true,
    example: { target: { model: "your-model", endpoint: "http://127.0.0.1:8000/v1", apiKeyEnv: "MODEL_API_KEY" },
      concurrency: [1], workload: { variant: "256k", mode: "standard", durationSeconds: 3600 } },
    expand(parameters) {
      const { concurrency } = parseAgentXConfig({ ...workflowObject(parameters.workload), concurrency: parameters.concurrency });
      return { run: { timeoutSeconds: 10800 }, resources: {
        target: { use: "measurement.target", scope: "worker", config: parameters.target } },
        output: { directory: "./results/agentx" }, workflow: { steps: [{ id: "points",
          forEach: { items: { value: concurrency.map(value => ({ id: "c" + value, concurrency: value })) }, as: "point", mode: "units", concurrency: 1 },
          steps: [{ id: "load", use: "agentx.replay", resources: { target: "target" },
            inputs: { concurrency: { ref: "point.concurrency" } }, config: { workload: parameters.workload } }] }] } };
    },
  });
}
