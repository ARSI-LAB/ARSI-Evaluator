import { isJsonValue, plainObject } from "../../core/validation/json.js";
import { assertUsage } from "../../core/results/record-validation.js";
import type { SolveResult } from "./contracts/result.js";

export function assertSolveResult(value: unknown): asserts value is SolveResult {
  if (!plainObject(value) || typeof value.finalText !== "string" || !plainObject(value.usage) ||
    Object.keys(value).some(k => !["finalText", "usage", "observations"].includes(k))) throw new TypeError("Invalid solve");
  assertUsage(value.usage);
  if (value.observations !== undefined && !isJsonValue(value.observations)) throw new TypeError("Invalid solve.observations");
}
