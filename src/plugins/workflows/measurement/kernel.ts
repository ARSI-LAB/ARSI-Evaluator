import { join } from "node:path";
import { observeMeasurementWindow } from "../../../infrastructure/process/measurement-window.js";
import type { Context } from "@deepseek-ai/cordis";
import { KernelBenchmark, parseKernelConfig } from "../../benchmarks/operator/kernel/index.js";
import { LocalEnvironment } from "../../environments/local/environment.js";
import { booleanPort, jsonPort, workflowObject } from "../../../core/workflow/values.js";
import { expectNonEmptyString, rejectUnknown } from "../../../core/validation/input.js";
import type { WorkflowContext, WorkflowObject } from "../../../core/contracts/workflow.js";
import { archiveMeasurements, measurementPort, measurementWorkspace, saveMeasurements } from "./common.js";

type SourceContext = Pick<WorkflowContext, "runtime" | "signal">;
async function lockedCases(manifest: string, context: SourceContext) {
  const benchmark = new KernelBenchmark(parseKernelConfig({ operation: "bench", manifest: context.runtime.resolvePath(manifest) }));
  const source = await benchmark.resolveSource(null, context.signal);
  const cases = [];
  for await (const ref of benchmark.enumerate(source, context.signal)) cases.push({ id: ref.id, manifest, revision: source.revision });
  return cases;
}

export function registerKernelMeasurement(ctx: Context) {
  ctx.evaluator.registerStep({ type: "kernel.cases", version: "1", apiVersion: 1, effects: "read",
    inputs: {}, outputs: { cases: jsonPort() }, resources: {},
    validateConfig(value) {
      const config = workflowObject(value);
      rejectUnknown(config, ["manifest"], "kernel.cases");
      return { manifest: expectNonEmptyString(config.manifest, "manifest") };
    },
    async execute(_inputs, config, context) { return { cases: await lockedCases(String(config.manifest), context) }; },
    async validateResume(outputs, config, context) {
      const current = await lockedCases(String(config.manifest), context);
      const saved = outputs.cases;
      if (!Array.isArray(saved) || current.length !== saved.length || current.some((row, i) =>
        workflowObject(saved[i]).revision !== row.revision || workflowObject(saved[i]).id !== row.id))
        throw new Error("Kernel measurement source changed");
    },
  });
  for (const operation of ["bench", "precision", "profile"] as const) {
    ctx.evaluator.registerStep({ type: "kernel." + operation, version: "1", apiVersion: 1, effects: "isolated-write",
      ...(operation === "bench" ? { measurementWindow: true as const } : {}),
      inputs: { candidate: jsonPort("arsi.kernel-case/v1") }, outputs: { measurements: measurementPort(),
        ...(operation === "precision" ? { passed: booleanPort() } : {}) }, resources: {},
      validateConfig(value) {
        const config = workflowObject(value);
        if ("manifest" in config || "operation" in config) throw new TypeError("The step selects its candidate and operation");
        const { requirePass, ...settings } = config;
        if (requirePass !== undefined && (operation !== "precision" || typeof requirePass !== "boolean"))
          throw new TypeError("requirePass must be a boolean on kernel.precision");
        parseKernelConfig({ ...settings, operation, manifest: "manifest.json" });
        return config;
      },
      async execute(inputs, config, context) {
        const candidate = workflowObject(inputs.candidate);
        const manifest = context.runtime.resolvePath(expectNonEmptyString(candidate.manifest, "manifest"));
        const { requirePass, ...parameters } = config;
        const settings = parseKernelConfig({ ...parameters, operation, manifest });
        const benchmark = new KernelBenchmark(settings);
        const source = await benchmark.resolveSource(null, context.signal);
        if (source.revision !== candidate.revision) throw new Error("Kernel candidate changed after selection");
        const id = expectNonEmptyString(candidate.id, "candidate.id");
        const task = await benchmark.prepare({ id, recordKey: id }, source, context.signal);
        return measurementWorkspace(async paths => {
          const session = await new LocalEnvironment().prepare(task.solveEnv, paths, "verify", context.signal);
          let completed = false;
          try {
            const conditions = { id, revision: source.revision, operation, device: settings.device,
              seeds: settings.seeds, warmup: settings.warmup, repeat: settings.repeat };
            let collectors: WorkflowObject = {};
            const measure = context.measure;
            const directory = join(paths.root, "measurement-window");
            const { raw, verdict } = measure
              ? await observeMeasurementWindow(directory, context.signal, async run => {
                const sample = await measure({ ...conditions, maxDurationSeconds: settings.timeoutSeconds, python: settings.python }, run);
                collectors = sample.collectors;
                return sample.value;
              }, conditions, signal => benchmark.measure(task, session, signal, directory))
              : await benchmark.measure(task, session, context.signal);
            const artifacts = await archiveMeasurements(paths.verifier, context);
            completed = true;
            const point = workflowObject({ conditions, collectors, values: raw, artifacts, validated: verdict.details });
            const measurements = await saveMeasurements([point], context);
            if (requirePass && verdict.passed !== true) throw new Error("Kernel precision check failed for " + id);
            return { measurements,
              ...(operation === "precision" ? { passed: verdict.passed === true } : {}) };
          } finally {
            try { if (!completed) await archiveMeasurements(paths.verifier, context, false); }
            finally { await session.dispose(AbortSignal.timeout(30000)); }
          }
        });
      },
    });
  }
  ctx.evaluator.registerWorkflow({ type: "kernel.measure", version: "1", apiVersion: 1, editable: true,
    example: { manifest: "./kernel-manifest.json", python: "python3", device: 0 },
    expand(parameters) {
      const { manifest, ...settings } = parameters;
      return { output: { directory: "./results/kernel" }, workflow: { steps: [
        { id: "source", use: "kernel.cases", config: { manifest } },
        { id: "cases", forEach: { items: { ref: "source.outputs.cases" }, as: "candidate", mode: "units", concurrency: 1 },
          steps: [{ id: "timing", use: "kernel.bench", inputs: { candidate: { ref: "candidate" } }, config: settings },
            { id: "summary", use: "measurement.summary", config: { fields: ["/candidateMs"] } }] },
      ] } };
    },
  });
}
