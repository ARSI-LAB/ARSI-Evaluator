import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { exportConfig } from "../../src/config/export.js";
import { patchReplay, replayOptions } from "../../src/domains/harness/benchmarks/patch-replay.js";
import { patchEvidence, readSourcePatch } from "../../src/domains/harness/benchmarks/patch-source.js";
import { parseHarborConfig } from "../../src/domains/harness/benchmarks/protocols/harbor/config.js";
import { digest } from "../../src/domains/harness/execution/patch-grading.js";
import { PatchScoreMetrics } from "../../src/domains/harness/metrics/patch-score.js";
import { computeSuccessRate } from "../../src/plugins/metrics/success-rate.js";
import { checkHermesLocalResources, supportsHermesPolicy } from "../../src/runtimes/hermes/tool-policy.js";
import { fixtureFailure, setHarnessVerdict, storeRecord, storeRun } from "../fixtures/results/store-fixture.js";
import { fingerprintConfig } from "../../src/core/results/run-manifest.js";
import { testUnits } from "../fixtures/results/units.js";
import { writeFixture } from "../fixtures/dataset-tasks.js";

const sha256 = digest(Buffer.alloc(0));
const signal = new AbortController().signal;

test.each(["replay", "simpleagent", "dsh"])("SWE-bench Pro %s playbook survives inspect and reload", async name => {
  const root = await mkdtemp(join(tmpdir(), "inspect-swe-"));
  try {
    const env = { MODEL_NAME: "fixture", MODEL_ENDPOINT: "https://example.invalid", MODEL_API_KEY: "fixture",
      SOURCE_RUN: root, DSH_RESOURCES: resolve("playbook/resources/dsh-deepswe") };
    const input = await loadConfig(resolve("playbook/swebench-pro", name + ".yaml"), {}, env);
    const document = exportConfig(input);
    expect(document).toMatchObject({ benchmark: { name: "swebench-pro", version: "2.0" } });
    if (name === "replay") expect(document).not.toHaveProperty("services");
    const path = join(root, "export.yaml");
    await writeFile(path, stringify(document));
    expect((await loadConfig(path, {}, env)).experiment).toEqual(input.experiment);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("locked replay accepts only a previous run and a binary result", () => {
  expect(replayOptions({ sourceRun: "previous" })).toEqual({ sourceRun: "previous" });
  expect(() => replayOptions({ sourceRun: "previous", solver: {} })).toThrow();
  expect(() => replayOptions({ sourceRun: " " })).toThrow();
  expect(() => parseHarborConfig({ grading: "git-patch-replay", source: { kind: "local", path: "." },
    scoring: { passThreshold: 0 } })).toThrow(/binary reward/);
  const result = { sourceRun: "old", sourceAttempt: "first", sha256, verdict: { passed: false, score: 0, details: {} } };
  expect(patchReplay.codec.parse(result)).toEqual(result);
  expect(() => patchReplay.codec.parse({ ...result, sha256: "invalid" })).toThrow();
  expect(() => patchReplay.codec.parse({ ...result, verdict: { ...result.verdict, score: 1 } })).toThrow();
});

test("the trial mean includes failed attempts but excludes pending units", async () => {
  const run = { ...storeRun, units: testUnits(["a", "b", "c", "d"]) };
  const make = (unitId: string) => storeRecord({ runId: run.runId, unitId, attemptId: "first" });
  const good = make("a");
  good.result = { schema: patchReplay.codec.schema, version: 1, payload: { sourceRun: "old", sourceAttempt: "first",
    sha256, verdict: { passed: true, score: 1, details: { replay: { initial: 0, applyCode: 1 } } } } };
  const failed = make("b");
  failed.executionStatus = "failed";
  delete failed.result;
  failed.assessment = { status: "unavailable", reason: "test" };
  const snapshot = { run, records: [good, failed], pendingUnitIds: ["c", "d"], digest: "" };
  const { value, files } = await new PatchScoreMetrics().compute(snapshot);
  expect(value).toMatchObject({ selected: 4, denominator: 2, verified: 1, ungraded: 1, pending: 2,
    initialCount: 1, differences: 1, applyFailures: 1, replayScore: 0.5 });
  expect(files[0]).toMatchObject({ status: "partial", data: { replayScore: 0.5 } });
  expect(computeSuccessRate(snapshot)).toMatchObject({ denominator: 3, rate: 1 / 3 });
});

test("source patches are selected by evidence kind and bound to their attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "source-patch-"));
  try {
    const key = { runId: "old", unitId: "a", attemptId: "1" };
    const source = { ...key, directory: "attempt" };
    const patch = { path: "alternate.diff", kind: "model-patch", format: "diff", sha256, size: 0 };
    const record = storeRecord(key);
    setHarnessVerdict(record, { score: 1, passed: true, details: { replay: { sha256, size: 0 } } });
    const files = (...items: typeof patch[]) => JSON.stringify({ schemaVersion: 3, files: items });
    await writeFixture(root, {
      "attempt/result.json": JSON.stringify(record),
      "attempt/files.json": files(patch),
      "attempt/alternate.diff": "",
    });
    await expect(patchEvidence(root, source, signal)).resolves.toMatchObject({ sha256, initial: null });
    await expect(patchEvidence(root, { ...source, unitId: "b" }, signal)).rejects.toThrow(/identity/);
    const prepared = await patchEvidence(root, source, signal);
    await writeFile(join(root, "attempt/alternate.diff"), "changed");
    await expect(readSourcePatch(prepared, "a", signal)).rejects.toMatchObject({ code: "TASK_DATA_INVALID" });
    await expect(patchEvidence(root, source, signal)).rejects.toMatchObject({ code: "TASK_DATA_INVALID" });
    await writeFile(join(root, "attempt/files.json"), files(patch, patch));
    await expect(patchEvidence(root, source, signal)).rejects.toThrow(/ambiguous/);
    await writeFile(join(root, "attempt/files.json"), files({ ...patch, path: "../private" }));
    await expect(patchEvidence(root, source, signal)).rejects.toThrow(/Unsafe/);
    const changed = { ...patch, size: 7, sha256: digest(Buffer.from("changed")) };
    await writeFile(join(root, "attempt/files.json"), files(changed));
    await expect(patchEvidence(root, source, signal)).rejects.toThrow(/verdict does not match/);
    await writeFile(join(root, "attempt/result.json"), JSON.stringify({ ...record, result: { ...record.result, version: 99 } }));
    await expect(patchEvidence(root, source, signal)).rejects.toThrow(/Unsupported domain result version/);
    record.executionStatus = "failed";
    record.errors = [fixtureFailure("verify", "VERIFY_EXEC_FAILED", "stopped before grading")];
    record.assessment = { status: "unavailable", reason: "failed" };
    delete record.result;
    await writeFile(join(root, "attempt/result.json"), JSON.stringify(record));
    await expect(patchEvidence(root, source, signal)).rejects.toThrow(/Missing source verdict/);
    const evidenceSha256 = fingerprintConfig({ record, files: JSON.parse(files(changed)) });
    await expect(patchEvidence(root, { ...source, evidenceSha256 }, signal)).resolves.toMatchObject({ sha256: changed.sha256 });
    await writeFile(join(root, "attempt/files.json"), files(patch));
    await expect(patchEvidence(root, { ...source, evidenceSha256 }, signal)).rejects.toThrow(/Published source evidence mismatch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restricted Hermes requires local tools and rejects executable plugins", async () => {
  expect(supportsHermesPolicy({ webSearch: "disabled", webFetch: "disabled" })).toBe(true);
  expect(supportsHermesPolicy({ webSearch: "disabled", webFetch: "enabled" })).toBe(false);
  await checkHermesLocalResources(resolve("tests/fixtures/harness-resources/hermes"), signal);
  const root = await mkdtemp(join(tmpdir(), "hermes-policy-"));
  try {
    await writeFixture(root, { "plugins/one/plugin.yaml": "name: hello", "plugins/one/__init__.py": "" });
    await expect(checkHermesLocalResources(root, signal)).rejects.toThrow(/plugin code/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
