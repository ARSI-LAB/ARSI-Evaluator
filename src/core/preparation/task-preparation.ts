import type { AttemptRecord, Failure } from "../contracts/result.js";
import type { UnitJob } from "../contracts/scheduler.js";
import type { PreparedUnit } from "../contracts/protocol.js";

export function unitId(unit: PreparedUnit): string {
  return unit.id;
}

export type DescribedUnit = { state: "described"; unit: PreparedUnit };

/** Dependencies are ready on the execution node. The attempt still opens its sessions. */
export type ReadyDependencies = {
  state: "ready";
  unit: PreparedUnit;
  readiness?: NonNullable<AttemptRecord["readiness"]>;
};

export type UnitPreparation =
  | { state: "on-demand" }
  | DescribedUnit
  | ReadyDependencies
  | { state: "failed"; failure: Failure };

export type DispatchEntry = { job: UnitJob; preparation: UnitPreparation };

export function onDemand(job: UnitJob): DispatchEntry {
  return { job, preparation: { state: "on-demand" } };
}
