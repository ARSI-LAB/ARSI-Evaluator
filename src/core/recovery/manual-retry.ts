import type { AttemptRecord } from "../contracts/result.js";
import { identifyNetworkFailure } from "../errors/network-failure.js";
import { hasUnconfirmedCleanup } from "../results/evaluation-outcome.js";

/** Only an explicitly selected task may replay a crash or a missing verifier dependency. */
export function matchesRetrySelection(record: AttemptRecord, unitIds: readonly string[]): boolean {
  if (!unitIds.length) return isManualRetryEligible(record);
  return unitIds.includes(record.key.unitId) && isManualRetryEligible(record, true);
}

export function isManualRetryEligible(record: AttemptRecord, selected = false): boolean {
  if (record.assessment.status === "valid" || hasUnconfirmedCleanup(record) || record.executionStatus === "cancelled") return false;
  if (selected && record.executionStatus === "failed" && record.errors.length === 1) {
    const failure = record.errors[0];
    if (failure?.phase === "execute" && ((failure.stage === "solve" && failure.code === "SOLVER_PROCESS_CRASHED") ||
        (failure.stage === "verify" && failure.code === "ENV_RUNTIME_ASSET_MISSING"))) return true;
  }
  return record.errors.some(failure => failure.code === "NETWORK_FAILURE" &&
      identifyNetworkFailure([{ code: failure.code, message: failure.message, details: failure.details }, ...(failure.causes ?? [])], { phase: failure.phase }) !== null) &&
    record.errors.every(failure => failure.code === "NETWORK_FAILURE");
}
