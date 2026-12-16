import type { RunComponents } from "../../../src/core/contracts/components.js";
import type { LoadedConfig } from "../../../src/config/loaded.js";
import type { WorkloadBenchmark, WorkloadDriver } from "../../../src/domains/inference-engine/workload.js";
import { bindProtocol } from "../../../src/core/execution/bind-protocol.js";
import { driverContract } from "../../../src/domains/inference-engine/contracts.js";
import { inferenceProtocol } from "../../../src/domains/inference-engine/benchmarks/protocol.js";
import { harness, source } from "./fakes.js";

export function measurementFixture(root: string) {
  const base = harness(root);
  const config: LoadedConfig = {
    ...base.config,
    experiment: { ...base.config.experiment, protocol: "infer-engine", runtimeSlot: "driver",
      components: { driver: { name: "fixture", config: {} } } },
  };
  const driver: WorkloadDriver = {
    requirements: () => [{ name: "node", version: "24", platform: "any" }],
    async runWorkload() {
      return { summary: "measured", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: {} };
    },
  };
  const benchmark: WorkloadBenchmark = {
    async resolveSource() { return source; },
    async *enumerate() { yield { id: "a", recordKey: "a" }; },
    async prepare({ id }) {
      return { id, workload: { id, label: "Public point", payload: { concurrency: 8 } },
        verification: { expected: "private" }, environment: { workdir: ".", image: null, runtime: [], initialFiles: [] } };
    },
    async verifyMeasurement() { return { passed: null, details: {} }; },
  };
  const protocol = inferenceProtocol(config.experiment, benchmark);
  const components: Omit<RunComponents, "benchmark"> & { benchmark: WorkloadBenchmark } = {
    ...base.components, benchmark, protocol, protocolIdentity: bindProtocol(protocol, benchmark, config.experiment),
    executor: driver, domain: new Map([["driver", { contract: driverContract.id, value: driver }]]),
  };
  return { components, driver, config, dispose: base.dispose };
}
