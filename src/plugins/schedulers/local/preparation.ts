import { unitId } from "../../../core/preparation/task-preparation.js";
import type { UnitPlan } from "../../../core/contracts/benchmark.js";
import type { PreparationContext } from "../../../core/contracts/preparation.js";
import { runPreparationRound } from "../../../core/preparation/preparation-round.js";
import { classifyError } from "../../../core/errors/classify.js";
import { runPreparationQueue } from "../shared/preparation-queue.js";
import type { UnitTask } from "../../../core/contracts/protocol.js";
import { preparationConcurrency } from "../../../core/preparation/preparation-timeout.js";
import { failureDecision } from "../../../core/policies/error-policy.js";

/** Open the batch barrier only after all bounded preparation workers have settled. */
export async function prepareBatch(plan: UnitPlan, context: PreparationContext, signal: AbortSignal): Promise<UnitTask[]> {
  return runPreparationRound(plan, context, signal, async (round, preparationSignal, startTask) => {
    const concurrency = preparationConcurrency(context.settings?.concurrency ?? 1, plan.tasks.length);
    if (concurrency !== 1) { round.mode = "batch"; round.concurrency = concurrency; }
    const tasks: (UnitTask | undefined)[] = new Array(plan.tasks.length);
    await runPreparationQueue(plan.tasks, concurrency, preparationSignal, async (task, index, taskSignal) => {
      const timing = round.tasks![index]!;
      const timer = startTask(timing);
      try {
        tasks[index] = await context.prepareTask(task, taskSignal, { roundId: round.id, timing, concurrency,
          defaultTimeoutSeconds: plan.preparation.defaultTimeoutSeconds, roundSignal: preparationSignal,
          ...(context.settings?.environmentTimeoutSeconds === undefined ? {} : { environmentTimeoutSeconds: context.settings.environmentTimeoutSeconds }) });
        timing.status = "ready";
      } catch (error) {
        const failure = classifyError(error, { phase: "prepare", component: "environment", fallbackCode: "ENV_PREPARATION_FAILED", secrets: context.sensitiveValues });
        timing.status = taskSignal.aborted ? "cancelled" : "error";
        timing.error = failure.message;
        timing.failure = failure;
        if (taskSignal.aborted) throw error;
        (plan.preparationFailures ??= []).push({ taskId: unitId(task), failure });
        if (["abort_run", "stop_dispatch"].includes(failureDecision(failure).action) ||
          (context.onError !== "continue")) throw error;
      } finally {
        timer.finish();
      }
    });
    return tasks.filter((task): task is UnitTask => task !== undefined);
  });
}
