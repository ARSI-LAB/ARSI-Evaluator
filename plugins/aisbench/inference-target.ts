import type { InferenceTargetAdapter } from "arsi-evaluator";
import { sglangEngineMetrics } from "./config.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "./validation.js";

export const aisbenchTarget: InferenceTargetAdapter = {
  loadKey: "aisbench",
  bind({ settings, load, workload, engine }) {
    rejectUnknown(settings, ["pythonExecutable", "version", "aisbenchWorkPath", "workingDirectory", "workRoot", "pollIntervalSeconds", "podInfo"], "target.load.aisbench");
    rejectUnknown(load.data, ["mmmuParquetDir", "outputDirectory", "corpusPath"], "target.load.data");
    const { version, podInfo, ...remote } = settings;
    const ssh = typeof load.ssh === "string" ? { host: load.ssh } : expectRecord(load.ssh, "target.load.ssh");
    const multimodal = workload.type === "synthetic-multimodal";
    return {
      ...(engine === "sglang" ? { performanceDefaults: { engineMetrics: sglangEngineMetrics } } : {}),
      solverConfig: {
        remote: { ...remote, ssh, aisbenchVersion: expectNonEmptyString(version, "target.load.aisbench.version") },
        ...(load.tokenizer === undefined ? {} : { tokenizerPath: load.tokenizer }),
        ...(podInfo === undefined ? {} : { podInfo }),
      },
      ...(multimodal && workload.manifest === undefined ? { benchmarkDefaults: { multimodalGeneration: {
        ...load.data, ...(workload.action === "prepare" ? { outputDirectory: load.data.outputDirectory ?? ".evaluator-prepared" } : {}),
      } } } : {}),
    };
  },
};
