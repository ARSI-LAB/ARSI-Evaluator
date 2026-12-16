import { expect, test } from "vitest";
import { assertAttemptRecord } from "../../src/core/results/record-validation.js";
import { harnessCodec, harnessResult } from "../../src/domains/harness/result.js";
import { validateDomainRecord } from "../../src/core/results/codec.js";
import { assertVerifyResult } from "../../src/domains/shared/verdict.js";
import { fixtureFailure, harnessIdentity, setHarnessVerdict, storeRecord } from "../fixtures/results/store-fixture.js";

function checkTask(task: unknown) {
  const record = storeRecord();
  Reflect.set(harnessResult(record)!, "task", task);
  validateDomainRecord(record, harnessIdentity, harnessCodec);
}

test("accepts a disclosed prompt without requiring a textual answer", () => {
  expect(() => checkTask({ prompt: "What is 2+2?" })).not.toThrow();
  expect(() => checkTask({ prompt: "What is 2+2?", answer: "4" })).not.toThrow();
});

test.each([
  { task: { prompt: " " } },
  { task: { prompt: "question", answer: null } },
  { task: { prompt: "question", taskDir: "/tmp" } },
])("rejects malformed disclosed task: $task", ({ task }) => {
  expect(() => checkTask(task)).toThrow(/task/);
});

test("accepts current records and nonfatal warnings on completed records", () => {
  expect(() => assertAttemptRecord(storeRecord())).not.toThrow();
  expect(() => assertAttemptRecord({ ...storeRecord(), warnings: [{ phase: "transfer", code: "TRANSFER_UNSAFE", message: "omitted link" }] })).not.toThrow();
});

test("execution and score states distinguish Agent budgets from infrastructure failure", () => {
  const agent = storeRecord();
  agent.executionStatus = "timed-out";
  agent.errors = [fixtureFailure("solve", "SOLVER_AGENT_TIMEOUT", "budget exhausted")];
  agent.assessment = { status: "valid", score: 0, passed: false };
  Object.assign(harnessResult(agent)!, { solve: null, verdict: null });
  const check = () => validateDomainRecord(agent, harnessIdentity, harnessCodec);
  expect(check).not.toThrow();
  agent.executionStatus = "completed";
  expect(check).toThrow(/verdict/);
  agent.executionStatus = "timed-out";
  agent.errors = [fixtureFailure("environment", "ENV_PREPARATION_TIMEOUT", "build timed out")];
  expect(check).toThrow(/verdict/);
  agent.assessment = { status: "unavailable", reason: "Setup failed" };
  expect(check).not.toThrow();
  agent.executionStatus = "failed";
  expect(check).not.toThrow();
  expect(() => assertAttemptRecord({ ...agent, errors: [] })).toThrow(/missing failure/);
});

test("current outcome fields are required and legacy duplicates are rejected", () => {
  for (const field of ["schemaVersion", "executionStatus", "assessment", "cleanupStatus"]) {
    const value = storeRecord(); Reflect.deleteProperty(value, field);
    expect(() => assertAttemptRecord(value)).toThrow();
  }
  for (const old of [{ status: "completed" }, { timeoutKind: "agent" }, { scoreStatus: "valid" }, { evaluationKind: "quality" }, { schemaVersion: 1 }])
    expect(() => assertAttemptRecord({ ...storeRecord(), ...old })).toThrow(/schema/);
});

test("accepts the solver runtime install phase", () => {
  const record = storeRecord();
  expect(() => assertAttemptRecord({ ...record, phaseDurationMs: { ...record.phaseDurationMs, install: 12 } })).not.toThrow();
  expect(() => assertAttemptRecord({ ...record, warnings: [{ phase: "install", code: "ENV_RUNTIME_INSTALL_FAILED", message: "cached" }] })).not.toThrow();
});

test("accepts a collected trajectory path and named failed checks", () => {
  const record = storeRecord();
  record.trajectory = "agent/trajectory.json";
  setHarnessVerdict(record, {
    score: 0.98,
    passed: false,
    details: { failedChecks: [{ name: "no_common_output_file_created", group: "response_contract", detail: "unexpected" }] },
  });
  expect(() => validateDomainRecord(record, harnessIdentity, harnessCodec)).not.toThrow();
});

test("accepts a record-level trajectory path without a verdict and rejects other paths", () => {
  expect(() => assertAttemptRecord({ ...storeRecord(), result: undefined, executionStatus: "timed-out", assessment: { status: "unavailable", reason: "deadline" },
    errors: [fixtureFailure("solve", "SOLVER_AGENT_TIMEOUT", "budget")], trajectory: "agent/trajectory.json" })).not.toThrow();
  for (const trajectory of ["agent/other.jsonl", "../agent/trajectory.json", null])
    expect(() => assertAttemptRecord({ ...storeRecord(), trajectory })).toThrow(/trajectory/);
});

test.each([
  { trajectory: "/tmp/trajectory.json" },
  { trajectory: "agent/other.jsonl" },
  { details: { failedChecks: [{ name: "" }] } },
  { details: { failedChecks: [{ name: "check", path: "secret" }] } },
])("rejects malformed verdict evidence: %j", patch => {
  expect(() => assertVerifyResult({ score: 0, passed: false, details: {}, ...patch })).toThrow(/verdict/);
});

test.each([null, {}, [null], [{ phase: "unknown", code: "skip", message: "link" }], [{ phase: "transfer", code: 1, message: "link" }], [{ phase: "transfer", code: "skip" }]].map(warnings => ({ warnings })))("rejects malformed persisted warnings: $warnings", ({ warnings }) => {
  expect(() => assertAttemptRecord({ ...storeRecord(), warnings })).toThrow(/warnings/);
});

test("a verdict without a score is valid: correctness does not require a reward", () => {
  const record = storeRecord();
  setHarnessVerdict(record, { passed: true, details: { checks: ["exact"] } });
  expect(() => assertAttemptRecord(record)).not.toThrow();
});

test.each([Number.NaN, Number.POSITIVE_INFINITY, "1", null])("a present score must still be a finite number: %s", score => {
  expect(() => assertVerifyResult({ score, passed: true, details: {} })).toThrow(/verdict/);
});

test("execution facts reject extra fields and malformed nested accounting before aggregation", () => {
  const record = storeRecord();
  for (const patch of [
    { key: { ...record.key, alias: "other" } },
    { collection: { ...record.collection, passed: true } },
    { stages: [{ name: "measure", durationMs: 1, passed: true }] },
    { stages: [{ name: " ", durationMs: 1 }] },
    { readiness: { roundId: "r", readyAt: record.startedAt, queueDurationMs: 0, other: true } },
    { accounting: { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, currency: null, cost: null, complete: true, other: 0 } },
  ]) expect(() => assertAttemptRecord({ ...record, ...patch })).toThrow(/STORE_RECORD_INVALID/);
});
