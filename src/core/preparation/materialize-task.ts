import { performance } from "node:perf_hooks";
import type { RunComponents } from "../contracts/components.js";
import type { RuntimeInstallation } from "../contracts/environment.js";
import type { UnitPreparationContext, UnitPreparer } from "../contracts/preparation.js";
import type { ProgressListener } from "../progress/progress.js";
import type { DescribedUnit, ReadyDependencies } from "./task-preparation.js";
import { safeProgress } from "../progress/live-progress.js";
import { bounded } from "../execution/bounded.js";
import { withPreparationTimeout } from "./preparation-timeout.js";

/** A round owns the runtime description. Cancelling a single waiter must not cancel its peers. */
export function createUnitMaterializer(
  components: Pick<RunComponents, "benchmark" | "environment" | "executor" | "protocol">,
  options: { sensitiveValues?: readonly string[]; onProgress?: ProgressListener } = {},
) {
  const { protocol, executor, benchmark, environment } = components;
  const progress = options.onProgress;
  const onProgress: ProgressListener | undefined = progress && (event => progress(safeProgress(event, options.sensitiveValues)));
  let installation: Promise<RuntimeInstallation | undefined> | undefined;
  return async ({ unit: task }: DescribedUnit, signal: AbortSignal, preparation: UnitPreparationContext): Promise<ReadyDependencies> => {
    signal.throwIfAborted();
    const id = task.id;
    const prepared = protocol.materialize ? await protocol.materialize(task, {
      environment, benchmark, ...(executor && { executor }), signal, preparation, ...(onProgress && { onProgress }),
      async prepareEnvironment(purpose, work, declaredSeconds) {
        const { timing, attemptId, concurrency } = preparation;
        const seconds = preparation.environmentTimeoutSeconds ?? declaredSeconds ?? preparation.defaultTimeoutSeconds;
        const started = performance.now();
        try {
          return await withPreparationTimeout(purpose, seconds, concurrency, signal, work, budget => {
            if (timing) (timing.environmentTimeouts ??= {})[purpose] = budget;
            onProgress?.({ phase: "prepare", unitId: id, ...(attemptId && { attemptId }),
              message: `Preparing ${purpose} environment; timeout ${budget.timeoutSeconds}s (base ${budget.baseSeconds}s × ${budget.multiplier}; preparation concurrency ${concurrency})` });
          });
        } finally {
          if (timing) timing.phaseDurationMs[purpose === "solve" ? "solveEnvironment" : "verifyEnvironment"] = performance.now() - started;
        }
      },
      installation: active => bounded(() => {
        installation ??= executor?.runtimeInstallation?.(preparation.roundSignal) ?? Promise.resolve(undefined);
        return installation;
      }, active),
    }) : task;
    signal.throwIfAborted();
    if (prepared.id !== id) throw new TypeError("Materialized unit identity changed");
    return { state: "ready", unit: prepared };
  };
}

export function createUnitPreparer(...args: Parameters<typeof createUnitMaterializer>): UnitPreparer {
  const materialize = createUnitMaterializer(...args);
  return async (task, signal, context) => (await materialize({ state: "described", unit: task }, signal, context)).unit;
}
