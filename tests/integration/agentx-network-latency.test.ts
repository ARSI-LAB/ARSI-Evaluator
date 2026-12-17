import { executionAccess } from "../../src/core/validation/environment-access.js";
import { reporting } from "../../src/domains/inference-engine/reporting.js";
import { testUnits } from "../fixtures/results/units.js";
import { inferenceCodec, inferenceResult } from "../../src/domains/inference-engine/result.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { expectRecord } from "../../src/core/validation/input.js";
import { AgentXReplayDriver, parseAgentXReplayConfig } from "../../src/domains/inference-engine/drivers/agentx-replay.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { normalizeAgentXExport } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/summary.js";
import { parseNetworkLatencyConfig } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/network-latency.js";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { AgentXPerformanceMetrics } from "../../src/domains/inference-engine/metrics/agentx-performance.js";
import { MarkdownReporter } from "../../src/plugins/reporters/markdown.js";
import { rebuildReport, saveReport } from "../../src/application/report/index.js";
import { writeBridgeTrajectory, workload, lexicon, profileExport, networkProfileExport } from "../fixtures/agentx/export.js";
import { measurementRecord, storeRun, inferenceIdentity } from "../fixtures/results/store-fixture.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function root() {
  await mkdir(".scratch", { recursive: true });
  const directory = await mkdtemp(resolve(".scratch/agentx-network-test-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const signal = () => new AbortController().signal;

test.each(["automatic", "manual"])("YAML %s calibration reaches saved local and Docker Solver observations", async mode => {
  const directory = await root();
  const tokenizer = join(directory, "tokenizer"); await mkdir(tokenizer);
  await writeFile(join(tokenizer, "tokenizer.json"), "controlled-tokenizer");
  const networkLatency = parseNetworkLatencyConfig(mode === "automatic" ? { mode, pingIntervalSeconds: 0.5 } : { mode, meanMs: 4 });
  const file = join(directory, "experiment.yaml");
  await writeFile(file, stringify({
    protocol: "infer-engine",
    benchmark: { name: "agentx" }, evaluation: { target: { service: { model: "fixture-model", base_url: "http://localhost:8000/v1", api_key: "${AGENTX_NETWORK_KEY}" },
      load: { tokenizer, agentx: { networkLatency, cacheDir: join(directory, "cache") } } }, workload: { type: "time-window" } },
  }));
  const loaded = await loadConfig(file, {}, { ...process.env, AGENTX_NETWORK_KEY: "controlled-secret" });
  for (const environmentName of ["local", "docker"]) {
    const paths = { root: join(directory, environmentName), execution: join(directory, environmentName, "agent"),
      validation: join(directory, environmentName, "verifier"), products: join(directory, environmentName, "artifacts") };
    const session = await new LocalEnvironment(directory).prepare({ workdir: ".", image: null, initialFiles: [], runtime: [] }, paths, executionAccess, signal());
    cleanup.push(() => session.dispose(signal()));
    session.runtime = { root: directory, identity: "controlled-runtime", persistent: false };
    async function* stream(text: string) { yield Buffer.from(text); }
    const key = { runId: "run", unitId: "point", attemptId: "attempt" };
    session.start = async command => {
      const request = expectRecord(JSON.parse(Buffer.from(command.input ?? "").toString("utf8")), "bridge request");
      expect(request.networkLatency).toEqual(networkLatency);
      await writeBridgeTrajectory(paths.execution, key);
      return { stdout: stream(JSON.stringify({ schemaVersion: 1, type: "result", export: networkProfileExport(),
        ...(mode === "automatic" ? { networkLatencyProbes: { total: 4, successful: 3, failed: 1 } } : {}) })),
      stderr: stream(""), done: Promise.resolve({ code: 0, signal: null }), stop: async () => {} };
    };
    const model = { name: "fixture-model", endpoint: "http://localhost:8000/v1", api: "openai-completions", provider: null };
    const solver = new AgentXReplayDriver(parseAgentXReplayConfig(loaded.experiment.components.driver?.config),
      { services: { default: { model, auth: { value: "controlled-secret", reference: null } } }, serviceName: "default", environmentName,
        configDirectory: directory, resolvePath: name => resolve(directory, name) });
    const result = await solver.runWorkload({ id: "point", label: "", payload: workload }, session,
      { key, paths, signal: signal() });
    const observations = expectRecord(result.observations, "observations");
    expect(observations.networkLatency).toMatchObject({ config: networkLatency, status: mode === "automatic" ? "partial" : "complete", rttMs: 4 });
    expect(JSON.parse(await readFile(join(paths.root, "performance", "agentx-summary.json"), "utf8"))).toEqual(observations);
    expect(JSON.stringify(observations)).not.toContain("controlled-secret");
  }
});

test("per-point reports preserve raw and adjusted metrics, failed probes and offline reproducibility", async () => {
  const directory = await root();
  const store = new LocalRunStore(); cleanup.push(() => store.close());
  const ids = ["point-1", "point-4", "point-8"];
  await store.create(directory, { ...storeRun, units: testUnits(ids), protocol: { ...inferenceIdentity, recovery: "resume" }, source: {
    source: "fixture", revision: workload.revision, metadata: {},
    files: [{ path: "traces.jsonl", origin: "https://fixture.invalid/traces", sha256: workload.sha256 }] } },
  { metrics: [{ name: "agentx-performance", config: {} }], reporter: { name: "markdown", config: {} } });
  for (const [index, unitId] of ids.entries()) {
    const key = { runId: storeRun.runId, unitId, attemptId: "attempt-1" };
    await store.allocate(key);
    const record = measurementRecord(key);
    inferenceResult(record)!.measurement!.observations = normalizeAgentXExport(index === 2 ? profileExport() : networkProfileExport(), { ...workload, concurrency: [1, 4, 8][index] ?? 1 }, lexicon, undefined,
      index === 0 ? { config: { mode: "automatic", pingIntervalSeconds: 1 }, probes: { total: 3, successful: 2, failed: 1 } }
        : index === 1 ? { config: { mode: "manual", meanMs: 4 } }
          : { config: { mode: "automatic", pingIntervalSeconds: 1 }, probes: { total: 3, successful: 0, failed: 3 } });
    await store.commit(record, { schemaVersion: 3, files: [], missing: [] });
  }
  await store.updateRun({ status: "completed", finishedAt: "2026-10-29T00:00:00.000Z", durationMs: 1000 });
  await saveReport(store, [new AgentXPerformanceMetrics()], new MarkdownReporter([reporting]), inferenceCodec);
  const runDirectory = join(directory, storeRun.runId);
  const automaticReport = await readFile(join(runDirectory, "points/c1/report.md"), "utf8");
  const manualReport = await readFile(join(runDirectory, "points/c4/report.md"), "utf8");
  const unavailableReport = await readFile(join(runDirectory, "points/c8/report.md"), "utf8");
  expect(automaticReport).toContain("校准数据状态：partial");
  expect(automaticReport).toContain("总计 3；成功 2；失败 1");
  expect(automaticReport).toContain("RTT 探测失败 1 次");
  expect(automaticReport).toContain("| point-1 | TTFT 原始 | ms | 12 | 10 | 25 | 31 | 120 |");
  expect(automaticReport).toContain("| point-1 | TTFT 扣除 RTT 后 | ms | 8.125 | 6 | 21 | 27 | 120 |");
  expect(manualReport).toContain("手动 RTT，配置值 4 ms");
  expect(manualReport).toContain("不适用（手动指定 RTT）");
  expect(unavailableReport).toContain("校准数据状态：unavailable");
  expect(unavailableReport).toContain("平均 RTT：— ms");
  expect(unavailableReport).toContain("| point-8 | TTFT 原始 | ms | 12 | 10 | 25 | 31 | 120 |");
  expect(unavailableReport).toContain("| point-8 | TTFT 扣除 RTT 后 | — | — | — | — | — | — |");
  const metricsFile = join(runDirectory, "points/c1/metrics/service/requests.json");
  const metrics = await readFile(metricsFile, "utf8");
  expect(JSON.parse(metrics).data.points[0].measurement.networkLatency.rttMs).toBe(4);
  await store.close();
  await rebuildReport(runDirectory);
  expect(await readFile(join(runDirectory, "points/c1/report.md"), "utf8")).toBe(automaticReport);
  expect(await readFile(join(runDirectory, "points/c4/report.md"), "utf8")).toBe(manualReport);
  expect(await readFile(join(runDirectory, "points/c8/report.md"), "utf8")).toBe(unavailableReport);
  expect(await readFile(metricsFile, "utf8")).toBe(metrics);
});
