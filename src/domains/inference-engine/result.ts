import { readDomainResult } from "../../core/results/codec.js";
import type { AttemptRecord } from "../../core/contracts/result.js";
import type { VerifyResult } from "../shared/verdict.js";
import type { Measurement, MeasurementStep } from "./workload.js";
import type { ResultCodec } from "../../core/contracts/protocol.js";
import { assertUsage, validFailure } from "../../core/results/record-validation.js";
import { assertVerifyResult } from "../shared/verdict.js";
import { assertJsonValue, expectRecord, rejectUnknown } from "../../core/validation/input.js";

export type InferenceResult = {
  measurement: Measurement | null;
  verdict: VerifyResult | null;
  steps?: MeasurementStep[];
};

export function assertMeasurement(value: unknown): asserts value is Measurement {
  const record = expectRecord(value, "measurement");
  rejectUnknown(record, ["summary", "usage", "observations"], "measurement");
  if (typeof record.summary !== "string") throw new TypeError("Invalid measurement summary");
  assertUsage(record.usage);
  assertJsonValue(record.observations, "observations");
}

function validatePoint(data: Record<string, unknown>) {
  if (data.measurement !== null) assertMeasurement(data.measurement);
  if (data.verdict !== null) {
    assertVerifyResult(data.verdict);
    if (data.verdict.passed !== null || data.verdict.score !== undefined || !data.measurement)
      throw new TypeError("Invalid measurement verdict");
  }
}

function assertResult(value: unknown): asserts value is InferenceResult {
  const data = expectRecord(value, "inference result");
  rejectUnknown(data, ["measurement", "verdict", "steps"], "inference result");
  validatePoint(data);
  if (data.steps !== undefined) {
    if (!Array.isArray(data.steps) || !data.steps.length) throw new TypeError("Invalid measurement steps");
    const seen = new Set<string>();
    for (const item of data.steps) {
      const step = expectRecord(item, "measurement step");
      rejectUnknown(step, ["name", "evidencePath", "startedAt", "finishedAt", "errors", "measurement", "verdict"], "measurement step");
      if (typeof step.name !== "string" || !/^[a-z][a-z0-9_-]*$/u.test(step.name) || seen.has(step.name) ||
        step.name !== step.evidencePath || typeof step.startedAt !== "string" || !Number.isFinite(Date.parse(step.startedAt)) ||
        typeof step.finishedAt !== "string" || !Number.isFinite(Date.parse(step.finishedAt)) || !Array.isArray(step.errors) || !step.errors.every(validFailure))
        throw new TypeError("Invalid measurement step");
      validatePoint(step);
      seen.add(step.name);
    }
  }
  assertJsonValue(value, "inference result");
}

export const inferenceCodec: ResultCodec<InferenceResult> = {
  schema: "inference.measurement", version: 1,
  parse(value) { assertResult(value); return value; },
  validateAssessment(result, assessment, facts) {
    if (assessment.status === "valid" && (assessment.passed !== undefined || assessment.score !== undefined ||
      !result.verdict || !result.measurement || facts.executionStatus !== "completed"))
      throw new TypeError("Inconsistent measurement assessment");
  },
};

export function inferenceResult(record: AttemptRecord | undefined): InferenceResult | undefined {
  return readDomainResult(record, inferenceCodec);
}
