import { tokenMeters } from "../../src/core/results/meters.js";
import { RequestRecorder } from "../../src/core/artifacts/request-observations.js";
import type { FileManifest } from "../../src/core/contracts/result.js";
import { startTiming } from "../../src/runtimes/shared/request-timing.mjs";
import { expect, test } from "vitest";
import { validateUploadManifest } from "../../src/infrastructure/transfer/protocol.js";
import { validateDomainRecord } from "../../src/core/results/codec.js";
import { harnessResult } from "../../src/domains/harness/result.js";
import { inferenceCodec, inferenceResult } from "../../src/domains/inference-engine/result.js";
import { inferenceIdentity, measurementRecord, setHarnessVerdict, storeRecord } from "../fixtures/results/store-fixture.js";

function upload() {
  const result = storeRecord();
  result.trajectory = "agent/trajectory.json";
  result.readiness = { roundId: "round", readyAt: result.startedAt, queueDurationMs: 0 };
  harnessResult(result)!.task = { prompt: "public prompt" };
  result.warnings = [];
  return { schemaVersion: 3, key: result.key, transferId: result.key.attemptId, files: [], missing: [], result };
}

test("remote uploads preserve current outcome, readiness and task evidence", () => {
  const value = upload();
  expect(validateUploadManifest(JSON.parse(JSON.stringify(value)))).toEqual(value);
});

test("remote uploads preserve exactly one verified observation inventory for their own attempt", async () => {
  const value = upload();
  const encode = async (id: string) => {
    const recorder = new RequestRecorder({ ...value.key, attemptId: id });
    startTiming("pi", recorder.observe).finish("completed");
    const files: FileManifest = { schemaVersion: 3, files: [], missing: [] };
    expect(await recorder.seal("unused", files, true)).toBe(true);
    return files.inlineObservations!;
  };
  const inlineObservations = await encode(value.key.attemptId);
  const actual = { ...value, inlineObservations };
  expect(validateUploadManifest(actual)).toEqual(actual);
  const other = await encode("other");
  expect(() => validateUploadManifest({ ...actual, inlineObservations: other })).toThrow(/inline observation/u);
  expect(() => validateUploadManifest({ ...actual, files: [{ path: "obs", format: "jsonl", kind: "runtime-observations",
    size: 1, required: false, sha256: "0".repeat(64) }] })).toThrow(/inline observation/u);
});

test("remote uploads retain attempt accounting", () => {
  const value = upload();
  value.result.accounting = tokenMeters({ usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 }, cost: null, currency: null, complete: true });
  expect(validateUploadManifest(JSON.parse(JSON.stringify(value)))).toEqual(value);
});

test("remote uploads reject malformed attempt accounting", () => {
  const value = upload();
  value.result.accounting = tokenMeters({ usage: { inputTokens: -1, outputTokens: 8, totalTokens: 7 }, cost: null, currency: null, complete: false });
  expect(() => validateUploadManifest(value)).toThrow(/Invalid uploaded attempt/);
  value.result.accounting = tokenMeters({ usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 }, cost: -1, currency: "USD", complete: true });
  expect(() => validateUploadManifest(value)).toThrow(/Invalid uploaded attempt/);
});

test("remote uploads preserve continuous quality and scoreless performance", () => {
  const value = upload();
  setHarnessVerdict(value.result, { passed: null, score: 0.75, details: {} });
  expect(harnessResult(validateUploadManifest(value).result)?.verdict).toMatchObject({ passed: null, score: 0.75 });
  value.result = measurementRecord();
  const check = () => validateDomainRecord(validateUploadManifest(value).result, inferenceIdentity, inferenceCodec);
  expect(check).not.toThrow();
  inferenceResult(value.result)!.verdict!.score = 1;
  expect(check).toThrow(/measurement verdict/);
});

test("remote uploads still reject unknown fields and invalid outcomes", () => {
  const value = upload();
  expect(() => validateUploadManifest({ ...value, result: { ...value.result, unknown: true } })).toThrow(/Invalid uploaded attempt/);
  Reflect.set(value.result.assessment, "status", "pending");
  expect(() => validateUploadManifest(value)).toThrow(/Invalid uploaded attempt/);
});

test("transport accepts protocol-defined evidence roots but never control files", () => {
  const entry = (path: string) => ({ ...upload(), files: [{ path, size: 0, sha256: "0".repeat(64), kind: "observation" }] });
  for (const path of ["queries/answer.json", "performance/driver/trace.json", "correctness/result.json", "steps/one/log.txt"])
    expect(validateUploadManifest(entry(path))).toEqual(entry(path));
  for (const path of ["result.json", ".writer.lock", "queries/../file", "custom/.ssh/key", "logs/.env"])
    expect(() => validateUploadManifest(entry(path))).toThrow();
});

test("the worker and collector use the same evidence schema and reject invalid cleanup facts", () => {
  const value = upload();
  const files = [{ path: "data.json", size: 0, sha256: "0".repeat(64), kind: "measurement", group: "performance" }];
  const payload = { ...value, files };
  expect(validateUploadManifest(payload).files).toEqual(files);
  expect(() => validateUploadManifest({ ...payload, schemaVersion: 2 })).toThrow(/version/u);
  expect(() => validateUploadManifest({ ...payload, result: { ...value.result,
    cleanup: { budgetMs: -1, completed: 0, issues: [] } } })).toThrow(/attempt record/u);
});
