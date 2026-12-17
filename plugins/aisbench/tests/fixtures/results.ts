import { createHash } from "node:crypto";
import { fingerprintConfig } from "arsi-evaluator";
import type { AttemptRecord, ResultSnapshot } from "arsi-evaluator";
import type { AisbenchSummary } from "../../evidence.js";

/** Public-contract fixtures; no store internals or runtime credentials are required. */
export function aisbenchSummary(): AisbenchSummary {
  return {
    schemaVersion: 1, kind: "aisbench", bundleDigest: "a".repeat(64), aisbenchVersion: "1.0.0",
    workload: {
      inputLength: 2048, outputLength: 512, dataCount: 160, concurrency: 16, requestRate: 0, testType: "stream",
      prefixCache: { enabled: true, prefixCount: 2, prefixRatio: 0.5, warmup: true, dp: 4, seed: 42 },
    },
    rows: [{ total_req: "160", qps: "3.4", "P99 TTFT": "8.1" }],
  };
}

export function aisbenchRecord(): AttemptRecord {
  const summary = aisbenchSummary();
  return {
    key: { runId: "run-1", unitId: `aisbench-${fingerprintConfig(summary.workload).slice(-16)}`, attemptId: "attempt-1" },
    schemaVersion: 4, executionStatus: "completed", assessment: { status: "valid" }, cleanupStatus: "cleaned",
    result: { schema: "inference.measurement", version: 1, payload: {
      measurement: { summary: "AISBench completed", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: {
        kind: "aisbench", schemaVersion: 2, unitId: "aisbench-" + fingerprintConfig(summary.workload).slice(-16),
        bundleDigest: summary.bundleDigest, aisbenchVersion: summary.aisbenchVersion, phase: "performance",
        planDigest: fingerprintConfig(summary.workload), collections: [], groups: [{ dataset: "gsm8k", model: "fixture",
          concurrency: 16, status: "measured", totals: summary.rows[0]!, statistics: summary.rows, workload: summary.workload }],
      } },
      verdict: { passed: null, details: { measurement: "aisbench", rowCount: 1, aisbenchVersion: "1.0.0" } },
    } }, errors: [],
    collection: { status: "complete", groups: { "performance": { status: "complete", expected: 1, collected: 1, incomplete: 0, missing: 0 } } }, environments: { solve: null, verify: null },
    startedAt: "2026-11-02T00:00:00.000Z", finishedAt: "2026-11-02T00:00:02.000Z", durationMs: 2000,
    stageDurationMs: { performance: 1500, validate: 100 }, phaseDurationMs: { execute: 1600, collect: 200, cleanup: 200 },
  };
}

export function aisbenchSnapshot(): ResultSnapshot {
  const record = aisbenchRecord();
  return {
    run: {
      schemaVersion: 4, preparationKind: "planned", protocol: { name: "infer-engine", version: "3", resultSchema: "inference.measurement",
        resultVersion: 1, layoutVersion: 2, root: "measurements", recovery: "single-run", subject: "fixture-model" }, runId: "run-1",
      source: { source: "aisbench", revision: "ac06bd619726663ac8c7b0c84c9b3cdbb041b062",
        files: [], metadata: { bundleDigest: "a".repeat(64) } },
      units: [record.key.unitId].map(id => ({ id, directory: createHash("sha256").update(id).digest("hex"), dimensions: null })), configFingerprint: "fixture-config",
      configSummary: { benchmark: "aisbench", executor: "aisbench-ssh", model: "fixture-model", environment: "local", scheduler: "local" },
      identity: { evaluator: { name: "arsi-evaluator", version: "0.1.0" }, runtime: { node: "v24.22.1", platform: "linux", arch: "x64" } },
      pluginVersions: { "aisbench-plugin": "fixture-plugin-version" },
      startedAt: record.startedAt, finishedAt: record.finishedAt, durationMs: 2000, status: "completed",
    },
    records: [record], pendingUnitIds: [], digest: "fixture-snapshot",
  };
}
