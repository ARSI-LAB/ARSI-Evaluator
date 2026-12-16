import type { InferenceTargetAdapter } from "../../../core/contracts/inference-target.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
type Row = Record<string, unknown>;
const sglangPerformance = { engineMetrics: ["sglang:token_usage", "sglang:num_running_reqs", "sglang:num_queue_reqs"] };

export const agentXTarget: InferenceTargetAdapter = {
  loadKey: "agentx", profilingUnit: "traces",
  bind({ settings: solver, load, service, engine }) {
    rejectUnknown(solver, ["pythonExecutable", "requestTimeoutSeconds", "tokenizerRevision", "trustRemoteCode", "networkLatency", "cacheDir"], "target.load.agentx");
    const telemetry = ascendTelemetry(load, service);
    return { ...(engine === "sglang" ? { performanceDefaults: sglangPerformance } : {}),
      solverConfig: { ...solver, ...(telemetry ? { telemetry } : {}), ...(load.ssh === undefined ? {} : { loadNode: expectNonEmptyString(load.ssh, "target.load.ssh") }),
      ...(load.tokenizer === undefined ? {} : { tokenizer: load.tokenizer }) } };
  },
};

function ascendTelemetry(load: Row, service: Row) {
  const telemetry = service.telemetry === undefined ? undefined : { ...expectRecord(service.telemetry, "target.service.telemetry") };
  if (telemetry?.ascend !== undefined) {
    const ascend = expectRecord(telemetry.ascend, "target.service.telemetry.ascend");
    if (ascend.mode === "local" && (service.ssh || load.ssh))
      throw new TypeError("target.service.telemetry.ascend.mode: local requires a local serving node and load generator; use a serving-node exporter or benchmark.collect: profiling");
    if (ascend.mode === "local" && ascend.devices === undefined && Array.isArray(service.devices))
      telemetry.ascend = { ...ascend, devices: service.devices.map(deviceId => ({ deviceId })) };
  }
  return telemetry;
}

export function recommendationTarget(defaultEngine: "sglang" | "vllm"): InferenceTargetAdapter {
  return {
    loadKey: "recommendation", defaultEngine,
    bind({ settings, load, service, engine }) {
      if (load.ssh) throw new TypeError("Recommendation runs the load generator locally");
      const telemetry = ascendTelemetry(load, service);
      if (telemetry?.vllm) throw new TypeError("Use benchmark.config.engineMetrics for recommendation engine metrics");
      rejectUnknown(settings, ["pythonExecutable", "requestTimeoutSeconds", "lengthToleranceTokens"], "target.load.recommendation");
      return {
        ...(engine !== defaultEngine ? { solverName: engine + "-gr" } : {}),
        ...(engine === "sglang" ? { performanceDefaults: sglangPerformance } : {}),
        ...(engine === "vllm" ? { benchmarkDefaults: { protocol: "vllm", engineMetrics: ["vllm:num_requests_running", "vllm:num_requests_waiting", "vllm:kv_cache_usage_perc"] } } : {}),
        solverConfig: { ...settings, ...(telemetry ? { telemetry } : {}), ...(load.tokenizer === undefined ? {} : { tokenizerPath: load.tokenizer }) },
      };
    },
  };
}
