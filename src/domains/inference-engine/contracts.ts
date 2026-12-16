import type { ComponentContract } from "../../core/contracts/component.js";
import type { PreparedWorkload, WorkloadBenchmark, WorkloadDriver } from "./workload.js";
import type { TaskSource } from "../../core/contracts/protocol.js";
import { validateArtifactDirectory } from "../../core/artifacts/directory-collection.js";

export const driverContract: ComponentContract<WorkloadDriver> = {
  id: "inference.workload-driver@1",
  accepts(value): value is WorkloadDriver {
    return !!value && typeof value === "object" && "runWorkload" in value && typeof value.runWorkload === "function" &&
      "requirements" in value && typeof value.requirements === "function";
  },
};

export function isWorkloadBenchmark(value: TaskSource): value is WorkloadBenchmark {
  return "verifyMeasurement" in value && typeof value.verifyMeasurement === "function";
}

function isPrepared(value: unknown): value is PreparedWorkload {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" &&
    "workload" in value && !!value.workload && typeof value.workload === "object" &&
    "label" in value.workload && typeof value.workload.label === "string" && "id" in value.workload &&
    value.workload.id === value.id && "environment" in value && "verification" in value;
}

export function parseWorkload(value: unknown): PreparedWorkload {
  if (!isPrepared(value)) throw new TypeError("Invalid prepared workload");
  if (value.artifactDirectory) validateArtifactDirectory(value.artifactDirectory);
  if (value.steps) {
    const seen = new Set<string>();
    if (!value.steps.length) throw new TypeError("Empty measurement plan");
    for (const { name, task } of value.steps) {
      if (!isPrepared(task) || task.id !== value.id || task.steps || seen.has(name) || task.artifactDirectory?.name !== name)
        throw new TypeError("Invalid measurement step");
      validateArtifactDirectory(task.artifactDirectory);
      seen.add(name);
    }
  }
  return value;
}
