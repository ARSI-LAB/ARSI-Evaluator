import { executionAccess } from "../../../core/validation/environment-access.js";
import type { EvaluationProtocol, UnitSource } from "../../../core/contracts/protocol.js";
import type { EffectiveConfig } from "../../../core/contracts/config.js";
import type { PreparedWorkload } from "../workload.js";
import { isWorkloadBenchmark, parseWorkload } from "../contracts.js";
import { inferenceCodec, type InferenceResult } from "../result.js";
import { executeWorkload } from "../execute.js";
import { measurementDirectory } from "./layout.js";

export function inferenceProtocol(config: EffectiveConfig, benchmark: UnitSource): EvaluationProtocol<PreparedWorkload, InferenceResult> {
  if (!isWorkloadBenchmark(benchmark)) throw new TypeError("Inference requires a workload benchmark");
  const service = config.components.driver?.service;
  return {
    ...(benchmark.resources && { resources: [...benchmark.resources] }),
    version: "3", layoutVersion: 2, root: "measurements", binaryAssessment: false,
    outputs: { execution: "driver", validation: "validation", products: "artifacts" }, codec: inferenceCodec,
    ...(service && {
      evidenceName: unit => measurementDirectory(unit.dimensions),
      metricFiles: benchmark.requestedMeasurements?.(config) ?? ["service/requests"],
    }),
    recovery: () => service ? "single-run" : "resume",
    subject: () => service ? config.services[service]?.name ?? service : config.benchmark.name,
    parseTask: parseWorkload,
    execute: (task, context) => executeWorkload(task, context, benchmark, !!service),
    incompleteEvidence(facts, missing) {
      const interrupted = facts.errors.some(error => error.code === "NETWORK_FAILURE") &&
        missing.every(file => file.kind === "trajectory" || file.kind === "session");
      const timedOut = facts.executionStatus === "timed-out" || facts.errors.some(error => error.code.endsWith("_TIMEOUT"));
      return interrupted || (!missing.length && timedOut) ? "warning" : "error";
    },
    assess(result, facts) {
      if (facts.executionStatus === "completed" && result.verdict) return { status: "valid" };
      return { status: result.measurement ? "invalid" : "unavailable", reason: facts.errors[0]?.code ?? "Missing measurement" };
    },
    async materialize(value, { executor, environment, prepareEnvironment, installation: describe }) {
      const task = parseWorkload(value);
      return prepareEnvironment("load", async signal => {
        if (!executor || !environment.materialize) throw new TypeError("Invalid workload preparation");
        const installation = await describe(signal);
        if (installation && !environment.supportsRuntimeInstallation) throw new Error("Environment cannot install the workload runtime");
        const spec = await environment.materialize({ ...task.environment,
          runtime: [...task.environment.runtime, ...executor.requirements()], ...(installation && { installation }) }, signal, undefined, undefined, { unitId: task.workload.id, access: executionAccess });
        return { ...task, environment: spec };
      });
    },
  };
}
