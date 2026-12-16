import type { AttemptRecord, Failure } from "../contracts/result.js";
import type { TaskJob } from "../contracts/scheduler.js";
import type { UnitTask } from "../contracts/protocol.js";

export function unitId(task: UnitTask): string {
  return task.id;
}

export type DescribedTask = { state: "described"; task: UnitTask };

/** Dependencies are ready on the execution node. The attempt still opens its sessions. */
export type ReadyDependencies = {
  state: "ready";
  task: UnitTask;
  readiness?: NonNullable<AttemptRecord["readiness"]>;
};

export type TaskPreparation =
  | { state: "on-demand" }
  | DescribedTask
  | ReadyDependencies
  | { state: "failed"; failure: Failure };

export type DispatchEntry = { job: TaskJob; preparation: TaskPreparation };

export function onDemand(job: TaskJob): DispatchEntry {
  return { job, preparation: { state: "on-demand" } };
}
