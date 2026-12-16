import type { ComponentContract } from "../../core/contracts/component.js";
import type { HarnessBenchmark } from "./contracts/benchmark.js";
import type { TaskSource } from "../../core/contracts/protocol.js";
import type { Solver } from "./contracts/solver.js";
import type { Verifier } from "./contracts/verifier.js";
import type { PreparedTask } from "./contracts/task.js";

export const solverContract: ComponentContract<Solver> = {
  id: "harness.solver@1",
  accepts(value): value is Solver {
    return !!value && typeof value === "object" && "solve" in value && typeof value.solve === "function" &&
      "requirements" in value && typeof value.requirements === "function";
  },
};

export const verifierContract: ComponentContract<Verifier> = {
  id: "harness.verifier@1",
  accepts(value): value is Verifier {
    return !!value && typeof value === "object" && "verify" in value && typeof value.verify === "function";
  },
};

export function isHarnessBenchmark(value: TaskSource): value is HarnessBenchmark {
  return "verify" in value && typeof value.verify === "function";
}
export function isHarnessTask(value: unknown): value is PreparedTask {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string" && "input" in value && "solveEnv" in value &&
    !!value.input && typeof value.input === "object" && "id" in value.input && value.id === value.input.id &&
    "prompt" in value.input && typeof value.input.prompt === "string";
}
