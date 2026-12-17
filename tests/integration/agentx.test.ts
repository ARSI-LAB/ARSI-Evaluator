import { executionAccess } from "../../src/core/validation/environment-access.js";
import { reporting } from "../../src/domains/inference-engine/reporting.js";
import { testUnits } from "../fixtures/results/units.js";
import { setTimeout as delay } from "node:timers/promises";
import { inferenceCodec } from "../../src/domains/inference-engine/result.js";
import "../fixtures/network-fetch.js";
import { resultDirectory } from "../../src/core/artifacts/artifacts.js";
import { expectRecord } from "../../src/core/validation/input.js";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { AgentXBenchmark, parseAgentXConfig } from "../../src/domains/inference-engine/benchmarks/agentx/agentx-benchmark.js";
import { AgentXPerformanceMetrics } from "../../src/domains/inference-engine/metrics/agentx-performance.js";
import { normalizeAgentXExport } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/summary.js";
import { lockAgentXLexicon } from "../../src/runtimes/agentx/runtime.js";
import { runEngine } from "../../src/application/run-engine.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { planResume } from "../../src/core/recovery/resume.js";
import { saveReport, rebuildReport } from "../../src/application/report/index.js";
import { MarkdownReporter } from "../../src/plugins/reporters/markdown.js";
import { LocalScheduler } from "../../src/plugins/schedulers/local/scheduler.js";
import { storeRun } from "../fixtures/results/store-fixture.js";
import { measurementFixture } from "../fixtures/engine/inference.js";
import { source } from "../fixtures/engine/fakes.js";
import { workload, lexicon, profileExport } from "../fixtures/agentx/export.js";
import type { SourceLock, EvaluationUnit } from "../../src/core/contracts/task.js";
import { EvaluatorError } from "../../src/core/errors/evaluator-error.js";
import { stringify } from "yaml";
import { runCli } from "../../src/cli/main.js";
import { AgentXReplayDriver, parseAgentXReplayConfig } from "../../src/domains/inference-engine/drivers/agentx-replay.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { normalizeTelemetry, type AgentXTelemetry } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/telemetry.js";
import { serverMetricsEvidence, telemetryConfig } from "../fixtures/agentx/server-metrics.js";

const cleanup: (() => Promise<void>)[] = [];
const signal = () => new AbortController().signal;
afterEach(async () => { vi.unstubAllEnvs(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function root() {
  await mkdir(".scratch", { recursive: true });
  const path = await mkdtemp(join(".scratch", "agentx-test-"));
  cleanup.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

test.each([60, 3600])("HF source locks exact bytes and passes the %s-second window to measurement points", async durationSeconds => {
  const cacheDir = await root();
  const bytes = '{"id":"controlled-trace"}\n';
  const digest = createHash("sha256").update(bytes).digest("hex");
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/api/")) {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ sha: "a".repeat(40), siblings: [{ rfilename: "traces.jsonl", lfs: { sha256: digest } }] }));
    } else response.end(bytes);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  vi.stubEnv("HF_ENDPOINT", `http://127.0.0.1:${address.port}`);
  const benchmark = new AgentXBenchmark(parseAgentXConfig({ concurrency: [1, 8], cacheDir, durationSeconds }), "local");
  const lock = await benchmark.resolveSource(null, signal());
  expect(lock.revision).toBe("a".repeat(40));
  expect(lock.files[0]?.sha256).toBe(digest);
  expect(await benchmark.resolveSource(lock, signal())).toEqual(lock);
  const refs: EvaluationUnit[] = [];
  for await (const ref of benchmark.enumerate(lock, signal())) refs.push(ref);
  expect(refs.map(ref => ref.id)).toEqual(["agentx-256k-standard-c1", "agentx-256k-standard-c8"]);
  const plan = await benchmark.planRun(refs, lock, signal());
  expect(plan.units[1]?.workload.payload).toMatchObject({ concurrency: 8, durationSeconds, sha256: digest, tracePath: "input/traces.jsonl" });
  expect(await readFile(plan.units[0]?.environment.initialFiles[0]?.source ?? "", "utf8")).toBe(bytes);
  const dockerPlan = await new AgentXBenchmark(benchmark.config, "docker").planRun(refs, lock, signal());
  expect(dockerPlan.units[0]?.environment.network).toBe("host");
  for (const task of [...plan.units, ...dockerPlan.units]) {
    expect(task.artifactDirectory).toEqual({ name: "performance", requiredFiles: ["harness.log"] });
    expect(task).not.toHaveProperty("input");
  }
  const task = plan.units[0]; if (!task) throw new Error("task fixture");
  const summary = normalizeAgentXExport(profileExport(), { ...workload, durationSeconds, sha256: digest }, lexicon);
  expect(await benchmark.verifyMeasurement(task, { summary: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: summary }, signal())).toMatchObject({ passed: null });
  await expect(benchmark.verifyMeasurement(task, { summary: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: { ...summary, workload: { ...summary.workload, concurrency: 8 } } }, signal())).rejects.toThrow(/locked measurement point/);
});

test("paired steps lock the same corpus and concurrency and skip diagnostics on a partial formal window", async () => {
  const dir = await root();
  await writeFile(join(dir, "traces.jsonl"), '{"id":"trace"}\n');
  const bench = new AgentXBenchmark(parseAgentXConfig({ localPath: dir, cacheDir: join(dir, "cache"), concurrency: [1, 8],
    measurementMode: "all", profiling: { exclusive: true, traceDirectory: resolve(dir, "traces") } }), "local");
  const source = await bench.resolveSource(null, signal());
  const refs: EvaluationUnit[] = [];
  for await (const ref of bench.enumerate(source, signal())) refs.push(ref);
  const plan = await bench.planRun(refs, source, signal());
  expect(plan.units).toHaveLength(2);
  for (const task of plan.units) {
    const [formal, diagnostic] = task.steps ?? [];
    if (!formal || !diagnostic) throw new Error("Missing paired steps");
    const locked = expectRecord(formal.task.workload.payload, "formal");
    expect(diagnostic.task.workload.payload).toMatchObject({ mode: "replay", concurrency: locked.concurrency,
      traceCount: locked.concurrency, sha256: locked.sha256 });
    const result = { summary: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null },
      observations: normalizeAgentXExport({ ...profileExport(), error_request_count: { unit: "requests", avg: 1 } },
        { ...workload, collection: { type: "performance" } }, lexicon) };
    expect(() => bench.evaluateSteps(task, [{ name: "performance", measurement: result, verdict: { passed: null, details: {} },
      evidencePath: "performance", errors: [], startedAt: "", finishedAt: "" }])).toThrow(/Profiling skipped/);
  }
});

test("tokenizer resume reuses its pinned revision, and content changes alter its identity", async () => {
  const path = await root();
  const directory = join(path, "tokenizer"); await mkdir(directory);
  await writeFile(join(directory, "tokenizer.json"), "first");
  const resolve = (name: string) => join(path, name);
  const first = await lockAgentXLexicon("tokenizer", undefined, join(path, "cache"), resolve, signal());
  expect(first.revision).toBe("local");
  await writeFile(join(directory, "tokenizer.json"), "changed");
  const second = await lockAgentXLexicon("tokenizer", undefined, join(path, "cache"), resolve, signal());
  expect(second.digest).not.toBe(first.digest);
  expect(await readFile(join(first.path, "tokenizer.json"), "utf8")).toBe("first");
});

test.each(["installation", "environment"] as const)("batch preparation limits the driver %s before execution", async slow => {
  const value = measurementFixture(await root());
  cleanup.push(() => value.dispose());
  const { components, config, driver } = value;
  config.experiment.run.onError = "continue";
  config.experiment.run.preparation = { mode: "batch", concurrency: 1,
    ...(slow === "environment" && { environmentTimeoutSeconds: 0.05 }) };
  components.benchmark.planRun = async (refs, source, signal) => ({
    units: await Promise.all(refs.map(ref => components.benchmark.prepare(ref, source, signal))),
    preparation: { defaultTimeoutSeconds: slow === "installation" ? 0.05 : 5 }, policy: { version: "1", source: "test" },
  });
  driver.runtimeInstallation = async signal => {
    if (slow === "installation") await delay(300, undefined, { signal });
    return { id: "test", commands: [], files: [], probes: [] };
  };
  components.environment.supportsRuntimeInstallation = true;
  const materialize = vi.fn<NonNullable<typeof components.environment.materialize>>(async (spec, active) => {
    if (slow === "environment") await delay(300, undefined, { signal: active });
    return spec;
  });
  components.environment.materialize = materialize;
  const execute = vi.spyOn(driver, "runWorkload");
  const result = await runEngine({ ...value, signal: signal() });
  expect(result.records[0]).toMatchObject({ executionStatus: "failed", errors: [{ code: "ENV_PREPARATION_TIMEOUT" }] });
  const timing = result.run.preparationRounds?.[0]?.units?.[0];
  expect(timing?.environmentTimeouts?.load).toMatchObject({ baseSeconds: 0.05, multiplier: 1, finishedAt: expect.any(String) });
  expect(timing?.phaseDurationMs.load).toBeGreaterThan(0);
  expect(materialize).toHaveBeenCalledTimes(slow === "environment" ? 1 : 0);
  expect(execute).not.toHaveBeenCalled();
});

test("performance payload survives public projection; timeout remains incomplete and resume restarts it", async () => {
  const path = await root(), value = measurementFixture(path);
  cleanup.push(() => value.dispose());
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 1;
  value.driver.runWorkload = async (input, _session, context) => {
    expect(input).toEqual({ id: "a", label: "Public point", payload: { concurrency: 8 } });
    await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true }));
    throw new Error("unreachable");
  };
  const result = await runEngine({ ...value, signal: signal() });
  expect(result.run.protocol.name).toBe("infer-engine");
  expect(result.records[0]).toMatchObject({ assessment: { status: "unavailable" }, executionStatus: "timed-out" });
  expect(planResume(result.run, await value.components.store.listAttempts(), result.run.configFingerprint).restartUnitIds).toEqual(["a"]);
  value.driver.runWorkload = async () => ({ summary: "measured", usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations: {} });
  await value.components.store.close();
  value.config.experiment.run.timeoutSeconds = 1;
  const resumed = await runEngine({ ...value, signal: signal(), resumeDirectory: join(value.config.experiment.output.directory, result.run.runId) });
  expect(resumed.records[0]).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" }, result: { payload: { verdict: { passed: null } } } });
  expect(planResume(resumed.run, await value.components.store.listAttempts(), resumed.run.configFingerprint).restartUnitIds).toEqual([]);
});

test.each(["none", "v2", "custom-duration"] as const)("offline reporting reproduces saved AgentX %s metrics without loading Python or credentials", async version => {
  const path = await root(), value = measurementFixture(path);
  cleanup.push(() => value.dispose());
  const solve = value.driver.runWorkload.bind(value.driver);
  const summary = normalizeAgentXExport(profileExport(), { ...workload, durationSeconds: version === "custom-duration" ? 60 : 3600 }, lexicon);
  if (version !== "none" && version !== "custom-duration") {
    const telemetry: AgentXTelemetry = normalizeTelemetry(telemetryConfig, "fixture-model", serverMetricsEvidence());
    if (version === "v2") {
      const hardware = telemetry.sources.find(source => source.kind === "ascend");
      if (!hardware) throw new Error("fixture hardware");
      const second = structuredClone(hardware);
      second.deviceId = 5;
      second.endpoint = "http://127.0.0.1:18096/metrics";
      for (const series of [...second.series, ...second.warmupSeries]) series.labels.device_id = "5";
      telemetry.sources.push(second);
    }
    summary.telemetry = telemetry;
  }
  value.driver.runWorkload = async (...args) => ({ ...await solve(...args), observations: summary });
  const locked: SourceLock = { ...source, revision: workload.revision,
    files: [{ path: "traces.jsonl", origin: "https://fixture.invalid/traces", sha256: workload.sha256 }] };
  await value.components.store.create(join(path, "runs"), { ...storeRun, source: locked, units: testUnits(["a"]), protocol: value.components.protocolIdentity },
    { metrics: [{ name: "agentx-performance", config: {} }], reporter: { name: "markdown", config: {} } });
  const job = { runId: "run-1", unitId: "a", attemptId: "attempt-1", ref: { id: "a", recordKey: "a" }, configFingerprint: "config-hash" };
  const record = await runTask(onDemand(job), value.components, locked, signal());
  expect(record.executionStatus).toBe("completed");
  await value.components.store.updateRun({ status: "completed", finishedAt: new Date().toISOString(), durationMs: 1000 });
  await saveReport(value.components.store, [new AgentXPerformanceMetrics()], new MarkdownReporter([reporting]), inferenceCodec);
  const directory = join(path, "runs", "run-1");
  const originalMetrics = await readFile(join(directory, "metrics/index.json"), "utf8");
  const originalReport = await readFile(join(directory, "report.md"), "utf8");
  await value.components.store.close();
  vi.stubEnv("MODEL_API_KEY", undefined); vi.stubEnv("PYTHON_BIN", "missing-python");
  await rebuildReport(directory);
  expect(await readFile(join(directory, "metrics/index.json"), "utf8")).toBe(originalMetrics);
  expect(await readFile(join(directory, "report.md"), "utf8")).toBe(originalReport);
  expect(originalReport).not.toContain("fixture-key");
  expect(originalReport).not.toContain("| agentx-performance |");
  if (version === "v2") expect(originalReport).toContain("#### NPU 5 / chip 0");
  if (version === "custom-duration") {
    expect(summary.comparable).toBe(false);
    expect(originalReport).toContain("custom\\_duration");
  }
});

test("an explicit Agent timeout code still cannot create a zero-scored performance result", async () => {
  const path = await root(), value = measurementFixture(path);
  cleanup.push(() => value.dispose());
  value.driver.runWorkload = async () => { throw new EvaluatorError("SOLVER_AGENT_TIMEOUT", "controlled timeout"); };
  value.config.experiment.run.unitIds = ["a"];
  const result = await runEngine({ ...value, signal: signal() });
  expect(result.records[0]).toMatchObject({ executionStatus: "failed", assessment: { status: "unavailable" }, result: { payload: { verdict: null } } });
});

test("dry-run rejects overlapping measurement points before source or Python I/O", async () => {
  const path = await root(), file = join(path, "invalid.yaml");
  await writeFile(file, stringify({ protocol: "infer-engine", benchmark: { name: "agentx" }, evaluation: { target: { service: { model: "fixture/model", base_url: "http://localhost:8000", api_key: "${AGENTX_TEST_KEY}" } }, workload: { type: "time-window" } }, scheduler: { name: "local", concurrency: 2 } }));
  vi.stubEnv("AGENTX_TEST_KEY", "controlled-key");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected source I/O"));
  const messages: string[] = [];
  try {
    expect(await runCli(["run", file, "--dry-run"], { out: line => { messages.push(line); }, error: line => { messages.push(line); } })).not.toBe(0);
    expect(messages.join("\n")).toContain("evaluation.concurrency");
    expect(fetch).not.toHaveBeenCalled();
    expect(messages.join("\n")).not.toContain("controlled-key");
  } finally { fetch.mockRestore(); }
});

test.each(["local", "docker"])("dry-run accepts %s host NPU sampling without starting a sampling session", async environment => {
  const path = await root(), file = join(path, "local-telemetry-docker.yaml");
  await writeFile(file, stringify({ protocol: "infer-engine", benchmark: { name: "agentx" }, evaluation: { target: { service: { model: "fixture/model", base_url: "http://localhost:8000", api_key: "${AGENTX_TEST_KEY}", devices: [4], telemetry: { ascend: { mode: "local" } } } }, workload: { type: "time-window" } },
    environment }));
  vi.stubEnv("AGENTX_TEST_KEY", "controlled-key");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected source I/O"));
  const messages: string[] = [];
  try {
    expect(await runCli(["run", file, "--dry-run"], { out: line => { messages.push(line); }, error: line => { messages.push(line); } })).not.toBe(0);
    expect(messages.join("\n")).not.toContain("Local Ascend telemetry requires environment=local");
    expect(fetch).toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

test("AgentX Trace preparation uses the explicit token rather than the process token", async () => {
  const path = await root(); const body = "controlled trace bytes";
  const authorizations: string[] = [];
  const server = createServer((request, response) => { authorizations.push(request.headers.authorization ?? ""); response.end(body); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  vi.stubEnv("HF_TOKEN", "unrelated-process-token");
  const dataset = "semianalysisai/cc-traces-weka-062126-256k";
  const lock: SourceLock = { source: "controlled-agentx", revision: "a".repeat(40), metadata: { dataset },
    files: [{ path: "traces.jsonl", origin: `http://127.0.0.1:${address.port}/traces.jsonl`, sha256: createHash("sha256").update(body).digest("hex") }] };
  const benchmark = new AgentXBenchmark(parseAgentXConfig({ cacheDir: join(path, "cache"), hfToken: "explicit-trace-token" }), "local",
    { async resolve() { return lock; }, async *rows() {} });
  const task = await benchmark.prepare({ id: "agentx-256k-standard-c1", recordKey: { concurrency: 1 } }, lock, signal());
  expect(authorizations).toEqual(["Bearer explicit-trace-token"]);
  expect(JSON.stringify(task)).not.toContain("explicit-trace-token");
});

test("remote tokenizer resume uses the original commit after main has advanced", async () => {
  const path = await root();
  let head = "a".repeat(40);
  const oldBytes = '{"version":"original"}', newBytes = '{"version":"updated"}';
  const requested: string[] = [];
  const server = createServer((request, response) => {
    requested.push(request.url ?? "");
    if (request.url?.startsWith("/api/models/")) {
      const revision = request.url.includes("/revision/main") ? head : "a".repeat(40);
      const bytes = revision === "a".repeat(40) ? oldBytes : newBytes;
      response.end(JSON.stringify({ sha: revision, siblings: [{ rfilename: "tokenizer.json",
        lfs: { sha256: createHash("sha256").update(bytes).digest("hex") } }] }));
    } else response.end(request.url?.includes("/resolve/" + "a".repeat(40)) ? oldBytes : newBytes);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture address");
  vi.stubEnv("HF_ENDPOINT", `http://127.0.0.1:${address.port}`);
  const resolvePath = (name: string) => join(path, name);
  const first = await lockAgentXLexicon("fixture/tokenizer", undefined, join(path, "cache"), resolvePath, signal());
  head = "b".repeat(40);
  const resumed = await lockAgentXLexicon("fixture/tokenizer", undefined, join(path, "cache"), resolvePath, signal(), { lexiconRevision: first.revision });
  expect(resumed.revision).toBe(first.revision);
  expect(resumed.digest).toBe(first.digest);
  expect(requested).toContain(`/api/models/fixture/tokenizer/revision/${first.revision}?blobs=true`);
  const fresh = await lockAgentXLexicon("fixture/tokenizer", undefined, join(path, "cache"), resolvePath, signal());
  expect(fresh.revision).toBe(head);
  expect(fresh.digest).not.toBe(first.digest);
});

test.each([
  { name: "process failure", code: 1, terminal: { schemaVersion: 1, type: "error" } },
  { name: "missing export", code: 0, terminal: { schemaVersion: 1, type: "result" } },
])("$name rejects the measurement and redacts diagnostics", async ({ code, terminal }) => {
  const path = resolve(await root()), directory = join(path, "tokenizer");
  await mkdir(directory); await writeFile(join(directory, "tokenizer.json"), "controlled-tokenizer");
  const paths = { root: path, execution: join(path, "agent"), validation: join(path, "verifier"), products: join(path, "artifacts") };
  const session = await new LocalEnvironment(path).prepare({ workdir: ".", image: null, initialFiles: [], runtime: [] }, paths, executionAccess, signal());
  cleanup.push(() => session.dispose(signal()));
  const stop = vi.fn(async () => {});
  async function* stream(text: string) { yield Buffer.from(text); }
  session.start = async () => {
    return { stdout: stream(JSON.stringify(terminal)), stderr: stream("error for fixture-secret"),
      done: Promise.resolve({ code, signal: null }), stop };
  };
  const model = { name: "fixture/model", endpoint: "http://localhost:8000", api: "openai-completions", provider: null };
  const auth = { value: "fixture-secret", reference: null };
  // The session's process protocol is controlled; this does not invoke Docker or Python.
  const solver = new AgentXReplayDriver(parseAgentXReplayConfig({ tokenizer: directory, cacheDir: join(path, "cache") }),
    { services: { default: { model, auth } }, serviceName: "default", environmentName: "docker",
      configDirectory: path, resolvePath: name => resolve(path, name) });
  await expect(solver.runWorkload({ id: "point", label: "", payload: workload }, session,
    { key: { runId: "run", unitId: "point", attemptId: "attempt" }, paths, signal: signal() })).rejects.toThrow();
  expect(stop).toHaveBeenCalledWith(500);
  const diagnostic = await readFile(join(paths.root, "performance", "bridge-stderr.log"), "utf8");
  expect(diagnostic).not.toContain(auth.value);
  expect(diagnostic).toContain("[redacted]");
  await expect(readFile(join(paths.root, "performance", "agentx-summary.json"))).rejects.toThrow();
});

test("a failed measurement publishes the surviving raw files and inventories missing evidence", async () => {
  const path = resolve(await root()), value = measurementFixture(path);
  cleanup.push(() => value.dispose());
  value.components.environment = new LocalEnvironment(path);
  value.driver.requirements = () => [];
  value.config.experiment.run.unitIds = ["a"];
  const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
  value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args),
    artifactDirectory: { name: "performance", requiredFiles: ["harness.log", "replay-coverage.json"] } });
  value.driver.runWorkload = async (_task, session) => {
    await mkdir(join(session.workdir, "performance"));
    await writeFile(join(session.workdir, "performance", "harness.log"), "partial replay");
    throw new Error("controlled harness failure");
  };
  const snapshot = await runEngine({ ...value, signal: signal() });
  const record = snapshot.records[0];
  expect(record, JSON.stringify(record?.errors)).toMatchObject({ executionStatus: "failed", collection: { groups: { performance: { status: "partial" } } } });
  if (!record) throw new Error("Missing attempt");
  const attempt = join(value.config.experiment.output.directory, snapshot.run.runId, resultDirectory(snapshot.run, record.key));
  const manifest = JSON.parse(await readFile(join(attempt, "files.json"), "utf8"));
  expect(manifest.missing).toContainEqual(expect.objectContaining({ path: "performance/outputs/replay-coverage.json" }));
  expect(await readFile(join(attempt, "performance/outputs/harness.log"), "utf8")).toBe("partial replay");
  expect(JSON.stringify(manifest)).not.toContain("artifacts.tar");
});
