import type { RunComponents } from "../contracts/components.js";
import type { RuntimeInstallation } from "../contracts/environment.js";
import type { TaskPreparationContext, TaskPreparer } from "../contracts/preparation.js";
import type { ProgressListener } from "../progress/progress.js";
import type { DescribedTask, ReadyDependencies } from "./task-preparation.js";
import { safeProgress } from "../progress/live-progress.js";
import { bounded } from "../execution/bounded.js";

/** A round owns the runtime description. Cancelling a single waiter must not cancel its peers. */
export function createTaskMaterializer(
  components: Pick<RunComponents, "benchmark" | "environment" | "executor" | "protocol">,
  options: { sensitiveValues?: readonly string[]; onProgress?: ProgressListener } = {},
) {
  const { protocol, executor, benchmark, environment } = components;
  const progress = options.onProgress;
  const onProgress: ProgressListener | undefined = progress && (event => progress(safeProgress(event, options.sensitiveValues)));
  let installation: Promise<RuntimeInstallation | undefined> | undefined;
  return async ({ task }: DescribedTask, signal: AbortSignal, preparation: TaskPreparationContext): Promise<ReadyDependencies> => {
    signal.throwIfAborted();
    const id = task.id;
    const prepared = protocol.materialize ? await protocol.materialize(task, {
      environment, benchmark, ...(executor && { executor }), signal, preparation, ...(onProgress && { onProgress }),
      installation: active => bounded(() => {
        installation ??= executor?.runtimeInstallation?.(preparation.roundSignal) ?? Promise.resolve(undefined);
        return installation;
      }, active),
    }) : task;
    signal.throwIfAborted();
    if (prepared.id !== id) throw new TypeError("Materialized unit identity changed");
    return { state: "ready", task: prepared };
  };
}

export function createTaskPreparer(...args: Parameters<typeof createTaskMaterializer>): TaskPreparer {
  const materialize = createTaskMaterializer(...args);
  return async (task, signal, context) => (await materialize({ state: "described", task }, signal, context)).task;
}
