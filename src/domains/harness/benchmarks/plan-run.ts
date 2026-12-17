import type { HarnessBenchmark } from "../contracts/benchmark.js";
import type { BenchmarkRunPlan } from "../../../core/contracts/benchmark.js";
import type { PreparedTask } from "../contracts/task.js";
import type { SourceLock, EvaluationUnit } from "../../../core/contracts/task.js";
import { planUnits } from "../../../core/preparation/plan-units.js";
import type { ActivityListener } from "../../../core/contracts/activity.js";
import { preparationTimeoutMs } from "../../../core/preparation/preparation-timeout.js";

/** Versioned benchmark policy, deliberately independent of run timeout overrides. */
export async function planBenchmarkRun(
  benchmark: Pick<HarnessBenchmark, "prepare">,
  refs: EvaluationUnit[],
  source: SourceLock,
  signal: AbortSignal,
  policy: BenchmarkRunPlan["policy"],
  fallbackSeconds: number,
  activity?: ActivityListener,
): Promise<BenchmarkRunPlan<PreparedTask>> {
  const plan = await planUnits(benchmark, refs, source, signal, policy, fallbackSeconds, activity);
  for (const task of plan.tasks) {
    if (task.input.id !== task.id) throw new TypeError(`Planned task identity differs: ${task.id}`);
    for (const limit of Object.values(task.preparationTimeoutSeconds ?? {})) preparationTimeoutMs(limit);
  }
  return plan;
}
