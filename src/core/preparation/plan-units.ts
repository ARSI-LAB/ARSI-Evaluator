import type { UnitSource, PreparedUnit } from "../contracts/protocol.js";
import type { BenchmarkRunPlan } from "../contracts/benchmark.js";
import type { SourceLock, EvaluationUnit } from "../contracts/task.js";
import { classifyError, declaredErrorCode } from "../errors/classify.js";
import { ERROR_CODES } from "../errors/registry.js";
import type { ActivityListener } from "../contracts/activity.js";
import { preparationTimeoutMs } from "./preparation-timeout.js";

/** Versioned benchmark policy, deliberately independent of run timeout overrides. */
export async function planUnits<T extends PreparedUnit>(
  benchmark: Pick<UnitSource<T>, "prepare">,
  refs: EvaluationUnit[],
  source: SourceLock,
  signal: AbortSignal,
  policy: BenchmarkRunPlan["policy"],
  fallbackSeconds: number,
  activity?: ActivityListener,
): Promise<BenchmarkRunPlan<T>> {
  preparationTimeoutMs(fallbackSeconds);
  const units: T[] = [];
  const preparationFailures: NonNullable<BenchmarkRunPlan["preparationFailures"]> = [];
  for (const ref of refs) {
    signal.throwIfAborted();
    const number = units.length + preparationFailures.length + 1;
    activity?.({ message: `Planning task ${number}/${refs.length} ${ref.id}`, lines: [`Reading task metadata ${number}/${refs.length}`] });
    const report = () => activity?.({ lines: [`Checked ${number}/${refs.length} units; ${preparationFailures.length} preparation failures`] });
    let task;
    try { task = await benchmark.prepare(ref, source, signal, activity); }
    catch (error) {
      signal.throwIfAborted();
      const declared = declaredErrorCode(error);
      // An explicit run failure must not become task-local, even when its cause
      // happens to contain a recoverable transport diagnostic.
      if (declared && ERROR_CODES[declared].scope === "run") throw error;
      const network = classifyError(error, { phase: "prepare", component: "source" });
      if (network.code === "NETWORK_FAILURE") { preparationFailures.push({ unitId: ref.id, failure: network }); report(); continue; }
      // Only explicitly task-local errors are recoverable here. Source identity,
      // I/O and configuration failures still invalidate the entire plan.
      if (declared !== "TASK_DATA_INVALID" && declared !== "BENCHMARK_UNSUPPORTED") throw error;
      const failure = classifyError(error, { phase: "prepare", component: "benchmark" });
      if (failure.code !== "TASK_DATA_INVALID" && failure.code !== "BENCHMARK_UNSUPPORTED") throw error;
      preparationFailures.push({ unitId: ref.id, failure });
      report();
      continue;
    }
    signal.throwIfAborted();
    if (task.id !== ref.id) throw new TypeError(`Planned task identity differs: ${ref.id}`);
    units.push(task);
    report();
  }
  activity?.({ lines: [`Planning completed ${refs.length}/${refs.length}; ${units.length} succeeded, ${preparationFailures.length} failed`] });
  return {
    units,
    ...(preparationFailures.length ? { preparationFailures } : {}),
    preparation: { defaultTimeoutSeconds: fallbackSeconds },
    policy,
  };
}
