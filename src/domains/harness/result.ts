import { readDomainResult } from "../../core/results/codec.js";
import type { Assessment, AttemptRecord, ExecutionFacts } from "../../core/contracts/result.js";
import type { AttemptStepResult, SolveResult } from "./contracts/result.js";
import type { VerifyResult } from "../shared/verdict.js";
import type { ResultCodec } from "../../core/contracts/protocol.js";
import type { JsonValue, TaskAttachment } from "../../core/contracts/task.js";
import { assertSolveResult } from "./validation.js";
import { assertVerifyResult } from "../shared/verdict.js";
import { assertAccounting, validFailure } from "../../core/results/record-validation.js";
import { assertJsonValue, expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { parseTaskAttachments } from "../../core/validation/multimodal.js";

export type HarnessResult = {
  solve: SolveResult | null;
  verdict: VerifyResult | null;
  steps?: AttemptStepResult[];
  task?: { prompt: string; answer?: JsonValue };
  inputAttachments?: TaskAttachment[];
};

function assertResult(value: unknown): asserts value is HarnessResult {
  const data = expectRecord(value, "harness result");
  rejectUnknown(data, ["solve", "verdict", "steps", "task", "inputAttachments"], "harness result");
  if (data.solve !== null) assertSolveResult(data.solve);
  if (data.verdict !== null) assertVerifyResult(data.verdict);
  if (data.steps !== undefined) {
    const names = new Set<string>();
    if (!Array.isArray(data.steps) || !data.steps.length) throw new TypeError("Invalid harness steps");
    for (const item of data.steps) {
      const step = expectRecord(item, "harness step");
      rejectUnknown(step, ["name", "evidencePath", "startedAt", "finishedAt", "errors", "solve", "verdict", "accounting"], "harness step");
      if (step.accounting !== undefined) assertAccounting(step.accounting);
      if (typeof step.name !== "string" || names.has(step.name) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(step.name) ||
          step.evidencePath !== "steps/" + step.name || typeof step.startedAt !== "string" || !Number.isFinite(Date.parse(step.startedAt)) ||
          typeof step.finishedAt !== "string" || !Number.isFinite(Date.parse(step.finishedAt)) || !Array.isArray(step.errors) || !step.errors.every(validFailure))
        throw new TypeError("Invalid harness step");
      names.add(step.name);
      if (step.solve !== null) assertSolveResult(step.solve);
      if (step.verdict !== null) assertVerifyResult(step.verdict);
    }
  }
  if (data.inputAttachments !== undefined) parseTaskAttachments(data.inputAttachments);
  if (data.task !== undefined) {
    const task = expectRecord(data.task, "task");
    rejectUnknown(task, ["prompt", "answer"], "task");
    if (typeof task.prompt !== "string" || !task.prompt.trim() || task.answer === null) throw new TypeError("Invalid disclosed task");
  }
  assertJsonValue(value, "harness result");
}

export const harnessCodec: ResultCodec<HarnessResult> = {
  schema: "harness.result", version: 1,
  parse(value) { assertResult(value); return value; },
  validateAssessment(result, assessment, facts) {
    if (assessment.status !== "valid") return;
    if (facts.executionStatus === "timed-out" && facts.errors.some(e => e.stage === "solve" && e.code === "SOLVER_AGENT_TIMEOUT") &&
      !result.verdict && assessment.passed === false && assessment.score === 0) return;
    if (facts.executionStatus !== "completed" || !result.solve || !result.verdict || assessment.passed !== (result.verdict.passed ?? undefined) ||
      assessment.score !== result.verdict.score) throw new TypeError("Inconsistent harness verdict");
  },
};

export function harnessResult(record: AttemptRecord | null | undefined): HarnessResult | undefined {
  return readDomainResult(record, harnessCodec);
}

export function assessHarness(result: HarnessResult, facts: ExecutionFacts): Assessment {
  if (facts.executionStatus === "timed-out" && !result.verdict && facts.errors.some(e => e.stage === "solve" && e.code === "SOLVER_AGENT_TIMEOUT"))
    return { status: "valid", passed: false, score: 0, reason: "Agent deadline" };
  if (!result.verdict || !result.solve || facts.executionStatus !== "completed")
    return { status: "unavailable", reason: facts.errors[0]?.code ?? "Missing verification" };
  const { score, passed } = result.verdict;
  return { status: "valid", ...(passed !== null && { passed }), ...(score !== undefined && { score }) };
}
