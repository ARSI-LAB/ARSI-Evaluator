import { isJsonValue, plainObject } from "../../core/validation/json.js";
import type { JsonValue } from "../../core/contracts/task.js";

export type VerifyResult = {
  /**
   * Optional benchmark-specific reward. Absence means "no score measured", never zero.
   * Correctness is carried by `passed` and aggregate metrics must not treat a missing score as 0.
   */
  score?: number;
  /** null means binary correctness was not measured. Performance results must also omit score. */
  passed: boolean | null;
  details: JsonValue;
};

function failedCheck(value: unknown): boolean {
  if (!plainObject(value) || typeof value.name !== "string" || value.name.trim() === "") return false;
  if (Object.keys(value).some(key => key !== "name" && key !== "group" && key !== "detail")) return false;
  if (value.group !== undefined && (typeof value.group !== "string" || value.group.trim() === "")) return false;
  if (value.detail !== undefined && typeof value.detail !== "string") return false;
  return true;
}

export function assertVerifyResult(value: unknown): asserts value is VerifyResult {
  // Absence means not measured, never zero; a present reward must be finite.
  if (!plainObject(value) || (value.score !== undefined && (typeof value.score !== "number" || !Number.isFinite(value.score))) ||
    (typeof value.passed !== "boolean" && value.passed !== null) || !isJsonValue(value.details)) throw new TypeError("Invalid verdict");
  if (Object.keys(value).some(k => !["score", "passed", "details"].includes(k))) throw new TypeError("Invalid verdict");
  if (plainObject(value.details) && Object.hasOwn(value.details, "failedChecks")) {
    const checks = value.details.failedChecks;
    if (!Array.isArray(checks) || !checks.every(failedCheck)) throw new TypeError("Invalid verdict.details.failedChecks");
  }
}
