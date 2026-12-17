import type { AttemptRecord } from "../../../core/contracts/result.js";
import { identifyNetworkFailure } from "../../../core/errors/network-failure.js";
import { isManualRetryEligible } from "../../../core/recovery/manual-retry.js";

/** Retry the whole task only after a failed model stream and confirmed cleanup. */
export function isStreamTaskRetryEligible(record: AttemptRecord): boolean {
  return isManualRetryEligible(record) && record.errors.every(failure => failure.stage === "solve" &&
    identifyNetworkFailure([failure, ...(failure.causes ?? [])], { phase: failure.phase, service: "model" })?.networkReason === "response-truncated");
}
