import { renderReportSection } from "../../src/plugins/reporters/blocks.js";
import { diagnosticBlocks, type Content } from "../../src/domains/shared/report-blocks.js";
const markdown = (items: Content[]) => renderReportSection({ id: "test", blocks: diagnosticBlocks(items) }).join("\n");
import { reporting } from "../../src/domains/inference-engine/reporting.js";
import { tokenMeters } from "../../src/core/results/meters.js";
import { testUnits } from "../fixtures/results/units.js";
import { inferenceCodec, inferenceResult } from "../../src/domains/inference-engine/result.js";
import { fixtureFailure } from "../fixtures/results/store-fixture.js";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { MarkdownReporter } from "../../src/plugins/reporters/markdown.js";
import { AgentXPerformanceMetrics } from "../../src/domains/inference-engine/metrics/agentx-performance.js";
import { DurationMetrics } from "../../src/plugins/metrics/duration.js";
import { UsageMetrics } from "../../src/plugins/metrics/usage.js";
import { normalizeAgentXExport } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/summary.js";
import { normalizeTelemetry } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/telemetry.js";
import { saveReport, rebuildReport } from "../../src/application/report/index.js";
import { unitReportSnapshot } from "../../src/application/report/snapshot.js";
import { storeRun, measurementRecord, inferenceIdentity } from "../fixtures/results/store-fixture.js";
import { workload, lexicon, profileExport } from "../fixtures/agentx/export.js";
import { serverMetricsEvidence, telemetryConfig } from "../fixtures/agentx/server-metrics.js";

const roots: string[] = [], stores: LocalRunStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const plugins = () => [new AgentXPerformanceMetrics(), new DurationMetrics(), new UsageMetrics()];
async function setup(concurrencies = [1, 4, 8], failed?: number, pending?: number, pointLayout = false) {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/agentx-reports-")); roots.push(root);
  const store = new LocalRunStore(); stores.push(store);
  const ids = concurrencies.map(n => `agentx-256k-standard-c${n}`);
  await store.create(root, { ...storeRun, protocol: { ...inferenceIdentity, recovery: pointLayout ? "single-run" : "resume" },
    units: pointLayout ? ids.map((id, i) => ({ id, directory: "c" + concurrencies[i]!, dimensions: concurrencies[i]! })) : testUnits(ids),
    ...(pointLayout ? { requestedMetrics: ["service/requests", "engine/engine", "resource/npu"] } : {}),
    source: { source: "fixture", revision: workload.revision, metadata: {},
      files: [{ path: "traces.jsonl", origin: "https://fixture.invalid/traces", sha256: workload.sha256 }] } },
  { metrics: plugins().map(metric => ({ name: metric.name, config: {} })), reporter: { name: "markdown", config: {} } });
  for (const n of concurrencies) {
    if (n === pending) continue;
    const key = { runId: storeRun.runId, unitId: `agentx-256k-standard-c${n}`, attemptId: "attempt-1" };
    await store.allocate(key);
    const record = measurementRecord(key);
    record.durationMs = n * 1000;
    const summary = normalizeAgentXExport(profileExport(), { ...workload, concurrency: n }, lexicon);
    const evidence = serverMetricsEvidence();
    summary.telemetry = normalizeTelemetry(telemetryConfig, "fixture-model", evidence);
    const measurement = inferenceResult(record)!.measurement!;
    measurement.observations = summary;
    measurement.usage = { inputTokens: n * 100, outputTokens: n * 10, totalTokens: n * 110 };
    record.accounting = tokenMeters({ usage: measurement.usage, cost: null, currency: null, complete: true });
    if (failed === n) {
      record.assessment = { status: "unavailable", reason: "measurement failed" };
      record.executionStatus = "failed";
      record.errors = [fixtureFailure("solve", "INTERNAL_ERROR", `failed-c${n}`)];
      delete record.result;
      delete record.accounting;
    }
    await store.commit(record, { schemaVersion: 3, files: [], missing: [] });
  }
  await store.updateRun({ status: failed || pending ? "error" : "completed", durationMs: 999999,
    finishedAt: "2026-09-18T01:00:00.000Z",
    ...(failed ? { failure: fixtureFailure("solve", "INTERNAL_ERROR", `failed-c${failed}`) } : {}) });
  return { store, directory: join(root, storeRun.runId) };
}

test("three concurrency points publish independent reports, metrics and working evidence links", async () => {
  const { store, directory } = await setup();
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const index = await readFile(join(directory, "report.md"), "utf8");
  expect(index).toContain("# AgentX 评测报告目录");
  expect(index).not.toContain("## Metrics");
  expect(index).not.toContain("TTFT");
  for (const n of [1, 4, 8]) {
    expect(index).toContain(`points/c${n}/report.md`);
    const location = join(directory, "points", `c${n}`);
    const report = await readFile(join(location, "report.md"), "utf8");
    const saved = JSON.parse(await readFile(join(location, "metrics/service/requests.json"), "utf8"));
    expect(saved.data.points).toHaveLength(1);
    expect(saved.data.points[0].measurement.workload.concurrency).toBe(n);
    expect(JSON.parse(await readFile(join(location, "metrics/efficiency/tokens.json"), "utf8")).data).toMatchObject({ selected: 1, recorded: 1, totalTokens: { total: n * 110 } });
    expect(JSON.parse(await readFile(join(location, "metrics/efficiency/duration.json"), "utf8")).data).toMatchObject({ runWallTimeMs: n * 1000, units: { count: 1 } });
    expect(JSON.parse(await readFile(join(location, "metrics/execution/accounting.json"), "utf8")).data).toMatchObject({ attempts: 1, durationMs: n * 1000 });
    expect(report).toContain("#### NPU 4 / chip 0");
    expect(report).toContain(`snapshotDigest: ${saved.snapshotDigest}`);
    expect(report).toContain("有效测量覆盖率：1/1");
    for (const other of [1, 4, 8].filter(other => other !== n)) expect(report).not.toContain(`agentx-256k-standard-c${other}`);
    const link = /\[result\]\(([^)]+)\)/u.exec(report)?.[1];
    if (!link) throw new Error("Missing result link");
    const result = JSON.parse(await readFile(resolve(location, link), "utf8"));
    expect(result.key.unitId).toBe(`agentx-256k-standard-c${n}`);

  }
});

test("failed sibling does not change a completed point's status or include its diagnostics", async () => {
  const { store, directory } = await setup([1, 4, 8], 8);
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const c1 = await readFile(join(directory, "points/c1/report.md"), "utf8");
  const c8 = await readFile(join(directory, "points/c8/report.md"), "utf8");
  expect(c1).toContain("Status: completed");
  expect(c1).not.toContain("failed-c8");
  expect(c1).not.toContain("INTERNAL_ERROR");
  expect(c8).toContain("Status: error");
  expect(c8).toContain("INTERNAL_ERROR");
  expect(c8).not.toContain("failed-c8");
  expect((await store.snapshot()).records.find(record => record.key.unitId === "agentx-256k-standard-c8")?.errors[0]?.message).toBe("failed-c8");
  expect(c8).not.toContain("agentx-256k-standard-c1");
});

test("offline rebuild is identical and repairs a missing or modified point report", async () => {
  const { store, directory } = await setup();
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const original = await readFile(join(directory, "points/c4/report.md"), "utf8");
  await store.close();
  await rebuildReport(directory);
  expect(await readFile(join(directory, "points/c4/report.md"), "utf8")).toBe(original);
  expect(await readdir(directory)).not.toContain("reports");
  await rm(join(directory, "points/c4/report.md"));
  await writeFile(join(directory, "points/c8/metrics/index.json"), "damaged");
  await rebuildReport(directory);
  const repaired = await readFile(join(directory, "points/c4/report.md"), "utf8");
  expect(repaired).toBe(original);
  expect(JSON.parse(await readFile(join(directory, "points/c8/metrics/index.json"), "utf8")).revision).toBe(1);
  expect(await readdir(directory)).not.toContain("reports");
});

test("single point retains the root detailed report", async () => {
  const { store, directory } = await setup([4]);
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const report = await readFile(join(directory, "report.md"), "utf8");
  expect(report).toContain("### 测量点 agentx-256k-standard-c4");
  expect(report).not.toContain("评测报告目录");
});

test("a pending point gets its own incomplete report with unknown usage", async () => {
  const { store, directory } = await setup([1, 4, 8], undefined, 8);
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const report = await readFile(join(directory, "points/c8/report.md"), "utf8");
  expect(report).toContain("未完成");
  expect(report).toContain("agentx-256k-standard-c8 | pending");
  expect(report).not.toContain("agentx-256k-standard-c1");
  const location = join(directory, "points/c8");
  expect(JSON.parse(await readFile(join(location, "metrics/efficiency/tokens.json"), "utf8")).data).toMatchObject({ selected: 1, recorded: 0, totalTokens: { total: null } });
  expect(JSON.parse(await readFile(join(location, "metrics/efficiency/duration.json"), "utf8")).data.runWallTimeMs).toBeNull();
});

test("report snapshot filters preparation, remote attempts and past attempts to its task", async () => {
  const { store } = await setup();
  const snapshot = await store.snapshot();
  const unitId = "agentx-256k-standard-c4";
  snapshot.run.preparationRounds = [{ id: "shared", unitIds: snapshot.run.units.map(unit => unit.id),
    policy: { version: "fixture", source: "fixture" }, timeoutPolicy: "unit-concurrency-v1", budgetSeconds: 3600,
    startedAt: snapshot.run.startedAt, deadlineAt: "2026-09-18T01:00:00.000Z",
    finishedAt: "2026-09-18T00:00:09.000Z", status: "error", error: "sibling preparation failed",
    units: snapshot.run.units.map(unit => unit.id).map(id => ({ unitId: id, status: "ready", queuedAt: snapshot.run.startedAt,
      startedAt: snapshot.run.startedAt, finishedAt: "2026-09-18T00:00:02.000Z",
      queueDurationMs: 0, durationMs: 2000, phaseDurationMs: {} })) }];
  snapshot.run.remoteAttempts = snapshot.records.map(record => ({ key: record.key,
    nodeId: null, hostname: null, state: "collected", transferId: null, receipt: null, message: null }));
  const selected = unitReportSnapshot(snapshot, unitId);
  expect(selected.attemptHistory).toHaveLength(1);
  expect(selected.run.remoteAttempts).toHaveLength(1);
  expect(selected.run.preparationRounds?.[0]).toMatchObject({ unitIds: [unitId], status: "ready",
    finishedAt: "2026-09-18T00:00:02.000Z" });
  expect(selected.run.preparationRounds?.[0]?.error).toBeUndefined();
  expect(selected.run.preparationRounds?.[0]?.units).toHaveLength(1);
  expect(selected.run.pluginVersions).not.toBe(snapshot.run.pluginVersions);
  expect(selected.records[0]?.key).not.toBe(snapshot.records[1]?.key);
  expect(selected.attemptHistory?.[0]?.key).not.toBe(snapshot.attemptHistory?.[1]?.key);
  expect(selected.run.remoteAttempts?.[0]).not.toBe(snapshot.run.remoteAttempts[1]);
  expect(selected.run.preparationRounds?.[0]?.units?.[0]).not.toBe(snapshot.run.preparationRounds[0]?.units?.[1]);
  expect(snapshot.run.units.map(unit => unit.id)).toHaveLength(3);
  expect(snapshot.run.preparationRounds[0]?.units).toHaveLength(3);
});

test("point report publication rejects directory junctions and unsafe target IDs", async () => {
  const { store, directory } = await setup();
  const snapshot = await store.snapshot();
  const base = { id: "../escape", unitId: snapshot.run.units.map(unit => unit.id)[0] ?? "", title: "test",
    snapshotDigest: snapshot.digest, files: [], markdown: "test" };
  await expect(store.saveReportBundle({ snapshotDigest: snapshot.digest, markdown: "index", documents: [base], files: [], mode: "update" })).rejects.toMatchObject({ code: "REPORT_FAILED" });
  const outside = join(dirname(directory), "outside"); await mkdir(outside);
  await symlink(outside, join(directory, "points"), process.platform === "win32" ? "junction" : "dir");
  await expect(saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec)).rejects.toThrow("Symlink evidence rejected");
  expect(await readdir(outside)).toEqual([]);
});

test("resume preserves independent point reports and retry updates only the current directory", async () => {
  const { store, directory } = await setup();
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec, "resume");
  const old = await readFile(join(directory, "reports/initial/points/c4/report.md"), "utf8");
  await store.updateRun({ durationMs: 12345 });
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  expect(await readFile(join(directory, "reports/initial/points/c4/report.md"), "utf8")).toBe(old);
  for (const name of ["initial", "resume-1"]) {
    const folder = join(directory, "reports", name, "points/c4");
    const markdown = await readFile(join(folder, "report.md"), "utf8");
    const link = /\[result\]\(([^)]+)\)/u.exec(markdown)?.[1];
    if (!link) throw new Error("Missing archived evidence link");
    expect(JSON.parse(await readFile(resolve(folder, link), "utf8")).key.unitId).toBe("agentx-256k-standard-c4");
    expect(JSON.parse(await readFile(join(folder, "metrics/efficiency/tokens.json"), "utf8")).data.selected).toBe(1);
  }
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec, "resume");
  expect((await readdir(join(directory, "reports"))).sort()).toEqual(["current.json", "initial", "resume-1", "resume-2"]);
});

test("point layout compares request statistics and rebuilds a failed point without creating task directories", async () => {
  const { store, directory } = await setup([1, 8], 8, undefined, true);
  await saveReport(store, plugins(), new MarkdownReporter([reporting]), inferenceCodec);
  const read = (path: string) => readFile(join(directory, path), "utf8");
  expect((await readdir(directory)).sort()).toEqual(["measurements", "points", "config.yaml", "manifest.json", "metrics", "report.md", "results.jsonl", "publication.json", ".writer.lock"].sort());
  const path = "metrics/service/requests.json";
  const original = await read(path);
  const index = JSON.parse(await read("metrics/index.json"));
  expect(index.files["service/requests"]).toMatchObject({ path: "service/requests.json", status: "partial" });
  expect(index.files["execution/operators"]).toMatchObject({ path: null, status: "disabled" });
  expect(JSON.parse(original).data.points[0].performance.values.statistics.ttft.unit).toBe("ms");
  expect(JSON.parse(original).data.points[1].reason).toContain("failed-c8");
  expect(await read("report.md")).toContain("measurements/c1/attempts/attempt-1/result.json");
  expect(await readdir(join(directory, "metrics"))).not.toContain("hardware");
  await store.close();
  await rm(join(directory, "metrics"), { recursive: true });
  await rm(join(directory, "report.md"));
  await rebuildReport(directory);
  expect(await read(path)).toBe(original);
  expect(JSON.parse(await read("metrics/index.json"))).toEqual(index);
});

test("device coverage stays partial when only one of two ranks supplies HBM", async () => {
  const { store } = await setup([1], undefined, undefined, true);
  const snapshot = await store.snapshot();
  snapshot.run.requestedMetrics = ["hardware/hbm"];
  const point = { unitId: snapshot.run.units.map(unit => unit.id)[0]!, collections: [{ profiling: { status: "measured", artifactDirectory: "measurements/c1/attempts/attempt-1/profiling",
    categories: { hbmBandwidth: { status: "partial", observed: 1, expected: 2, reason: "missing rank 1" } },
    exports: [{ artifactDirectory: "trace/rank0", native: { hbmChannels: [{ meanMBps: 351 }] },
      artifacts: { outputs: ["ascend_pytorch_profiler_0.db"] } }] } }] };
  const file = new AgentXPerformanceMetrics().series(snapshot, { applicable: true, points: [point] }).find(f => f.path === "hardware/hbm");
  expect(file).toMatchObject({ status: { c1: "partial" }, points: [{ profiling: { status: "partial", values: {
    coverage: { hbmBandwidth: { expected: 2, observed: 1 } }, ranks: [{ files: ["measurements/c1/attempts/attempt-1/profiling/trace/rank0/ascend_pytorch_profiler_0.db"],
      statistics: { hbmChannels: [{ meanMBps: 351 }] } }] } } }] });
});

test("a partial sampler inventory preserves the diagnostic and raw series location", async () => {
  const { renderAgentXTables } = await import("../../src/domains/inference-engine/reporters/agentx-tables.js");
  const lines = renderAgentXTables({ applicable: true, points: [{ unitId: "c1", measurement: null,
    collections: [{ profiling: { status: "partial", localMetrics: { endpoint: "local", rawSeries: "trace/node.jsonl" } } }] }] });
  expect(markdown(lines)).toContain("缺少汇总数据");
  expect(markdown(lines)).toContain("trace/node.jsonl");
});
