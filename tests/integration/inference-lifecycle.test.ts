import { computeDuration } from "../../src/plugins/metrics/duration.js";
import { SuccessRateMetrics } from "../../src/plugins/metrics/success-rate.js";
import { testUnits } from "../fixtures/results/units.js";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test } from "vitest";
import { runEngine } from "../../src/application/run-engine.js";
import { resultDirectory } from "../../src/core/artifacts/artifacts.js";
import { bindProtocol } from "../../src/core/execution/bind-protocol.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { inferenceProtocol } from "../../src/domains/inference-engine/benchmarks/protocol.js";
import { inferenceResult } from "../../src/domains/inference-engine/result.js";
import { AgentXPerformanceMetrics } from "../../src/domains/inference-engine/metrics/agentx-performance.js";
import { AgentXBenchmark } from "../../src/domains/inference-engine/benchmarks/agentx/agentx-benchmark.js";
import { normalizeAgentXExport } from "../../src/domains/inference-engine/benchmarks/agentx/evidence/summary.js";
import { DockerEnvironment } from "../../src/plugins/environments/docker/environment.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { LocalScheduler } from "../../src/plugins/schedulers/local/scheduler.js";
import { EVALUATOR_NODE_EXECUTABLE, PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { readProcess } from "../../src/infrastructure/process/output.js";
import { captureServiceProfile } from "../../src/runtimes/agentx/service-profile.js";
import { measurementFixture } from "../fixtures/engine/inference.js";
import { source } from "../fixtures/engine/fakes.js";
import { fixtureTrajectory, storeRun } from "../fixtures/results/store-fixture.js";
import { workload, lexicon, profileExport } from "../fixtures/agentx/export.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function serviceFixture(points = 1) {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/inference-lifecycle-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const value = measurementFixture(root);
  cleanup.push(value.dispose);
  const { components, config: { experiment } } = value;
  experiment.components.driver!.service = "default";
  experiment.run.onError = "continue";
  experiment.scheduler.config.concurrency = 1;
  components.scheduler = new LocalScheduler(1);
  components.benchmark.enumerate = async function* () {
    for (let index = 1; index <= points; index++) yield { id: "c" + index, recordKey: index, dimensions: index };
  };
  const protocol = inferenceProtocol(experiment, components.benchmark);
  components.protocol = protocol;
  components.protocolIdentity = bindProtocol(protocol, components.benchmark, experiment);
  return { ...value, root, signal: new AbortController().signal };
}

async function runPaired(name: string,
  mode?: "decision" | "resume" | "performance" | "profiling" | "missing" | "archive" | "partial-trajectory" | "missing-session" | "early-stop" | "overrun") {
  const value = await serviceFixture();
  const { root, driver, components } = value;
  if (name === "docker") value.config.experiment.run.timeoutSeconds = 90;
  const { benchmark } = components;
  const prepare = benchmark.prepare;
  const phases = ["performance", "profiling"];
  benchmark.prepare = async (...args) => {
    const task = await prepare(...args);
    if (name === "docker") task.environment = { ...task.environment, network: "host", image: PINNED_NODE_IMAGE };
    return { ...task, steps: phases.map(phase => ({ name: phase, task: {
      ...task, workload: { ...task.workload, label: phase }, artifactDirectory: { name: phase, requiredFiles: ["harness.log"] },
    } })) };
  };
  benchmark.evaluateSteps = mode === "early-stop" || mode === "overrun"
    ? () => ({ continue: mode === "overrun", verdict: { passed: null, details: { sufficient: true } } })
    : AgentXBenchmark.prototype.evaluateSteps;
  if (mode === "decision") {
    benchmark.enumerate = async function* () { yield { id: "agentx-c1", recordKey: 1, dimensions: 1 }; };
    benchmark.resolveSource = async () => ({ ...source, revision: workload.revision,
      files: [{ path: "traces.jsonl", origin: "https://fixture.invalid/traces", sha256: workload.sha256 }] });
  }
  components.environment = name === "docker" ? new DockerEnvironment() : new LocalEnvironment(root);
  if (mode === "resume" || mode === "performance" || mode === "profiling" || mode === "missing") {
    const allocate = components.environment.prepare.bind(components.environment);
    components.environment.prepare = async (...args) => {
      const session = await allocate(...args);
      if (mode === "resume") session.resumePublicAccess = async () => { throw new Error("Cannot resume measurement"); };
      const download = session.download.bind(session);
      session.download = async (path, destination, signal) => {
        if (path === mode) throw new Error("Download failed");
        await download(path, destination, signal);
        if (mode === "missing") await rm(join(destination, "harness.log"));
      };
      return session;
    };
  }
  const tokenizer = join(root, "tokenizer");
  await mkdir(tokenizer);
  await writeFile(join(tokenizer, "model"), "test");
  const sessions: string[] = [];
  Object.assign(driver, { trajectory: "atif" });
  driver.requirements = () => [];
  driver.prepare = async (session, context) => {
    sessions.push(session.id);
    await session.upload(tokenizer, "agentx-tokenizer", context.signal);
    return {
      async runWorkload({ label }, { signal, paths, key }) {
        const script = 'const f=require("node:fs"), p=process.argv[1]; f.mkdirSync(p); f.writeFileSync(p+"/harness.log",p);';
        const executable = name === "docker" ? EVALUATOR_NODE_EXECUTABLE : process.execPath;
        const handle = await session.start({ executable, args: ["-e", script, label],
          cwd: session.workdir, env: {}, input: null }, signal);
        const exit = await readProcess(handle, signal);
        if (exit.code !== 0) throw new Error(exit.stderr);
        const sequence = mode === "partial-trajectory" ? [1] : [1, 2];
        await writeFile(join(paths.execution, "trajectory.json"), fixtureTrajectory(sequence, key));
        if (mode !== "missing-session") await writeFile(join(paths.execution, "session.jsonl"), "{}\n");
        if (mode === "archive") {
          await mkdir(join(paths.root, label), { recursive: true });
          await writeFile(join(paths.root, label, "driver"), "blocks trajectory archive");
        }
        return { summary: label, usage: { inputTokens: null, outputTokens: null, totalTokens: null },
          observations: normalizeAgentXExport(mode === "decision"
            ? { ...profileExport(), error_request_count: { unit: "requests", avg: 1 } } : profileExport(), { ...workload, collection: { type: "performance" } }, lexicon) };
      },
    };
  };
  const result = await runEngine(value);
  const [record] = result.records;
  if (!record) throw new Error("Missing measurement");
  const attempt = join(value.config.experiment.output.directory, result.run.runId, resultDirectory(result.run, record.key));
  return { record, attempt, sessions, phases, result };
}

const docker = process.env.EVALUATOR_TEST_DOCKER === "1" && process.platform === "linux";
test.each(docker ? ["local", "docker"] : ["local"])("AgentX-style paired measurements reuse a writable %s session and archive both steps", async name => {
  const { record, attempt, sessions, phases } = await runPaired(name);
  expect(record, JSON.stringify(record.errors)).toMatchObject({ executionStatus: "completed", errors: [], cleanupStatus: "cleaned",
    assessment: { status: "valid" } });
  expect(sessions).toEqual([expect.any(String), sessions[0]]);
  expect(inferenceResult(record)?.steps?.map(step => step.measurement?.summary)).toEqual(phases);
  for (const phase of phases) {
    expect(await readFile(join(attempt, phase, "outputs/harness.log"), "utf8")).toBe(phase);
    const trajectory = JSON.parse(await readFile(join(attempt, phase, "driver/trajectory.json"), "utf8"));
    expect(trajectory.trajectory_id).toBe(record.key.attemptId + "/" + phase);
  }
}, 120000);

test("a benchmark can explicitly finish after the first successful step", async () => {
  const { record, sessions } = await runPaired("local", "early-stop");
  expect(sessions).toHaveLength(1);
  expect(record.assessment.status).toBe("valid");
  expect(inferenceResult(record)?.verdict?.details).toEqual({ sufficient: true });
});

test("a benchmark that asks for more steps than planned cannot certify the last step as the result", async () => {
  const { record, sessions } = await runPaired("local", "overrun");
  expect(sessions).toHaveLength(2);
  expect(record.assessment.status).toBe("invalid");
  expect(inferenceResult(record)?.verdict).toBeNull();
  expect(record.errors).toContainEqual(expect.objectContaining({ code: "VERIFY_RESULT_INVALID" }));
});

const archiveFailures = ["performance", "profiling", "missing", "archive", "partial-trajectory", "missing-session"] as const;
test.each(archiveFailures)("incomplete %s archive cannot certify a paired measurement", async failure => {
  const { record, sessions, result } = await runPaired("local", failure);
  expect(sessions).toHaveLength(failure === "profiling" ? 2 : 1);
  expect(result.run.status).toBe("error");
  expect(record.executionStatus).toBe("failed");
  expect(record.assessment.status).toBe("invalid");
  const saved = inferenceResult(record);
  expect(saved?.verdict).toBeNull();
  expect(saved?.steps?.[0]).toMatchObject({ name: "performance", measurement: { summary: "performance" }, verdict: { passed: null } });
  expect(saved?.steps?.at(-1)?.errors).toContainEqual(expect.objectContaining({ phase: "collect", code: "ARTIFACT_COLLECTION_INCOMPLETE" }));
  if (failure !== "profiling") {
    const metrics = await new AgentXPerformanceMetrics().calculate(result);
    expect(metrics).toMatchObject({ points: [{ status: "invalid", measurement: null, collections: [{ profiling: { status: "skipped" } }] }] });
  }
});

test("failed resume preserves the performance evidence and never starts profiling", async () => {
  const { record, attempt, sessions } = await runPaired("local", "resume");
  expect(record).toMatchObject({ executionStatus: "failed", cleanupStatus: "cleaned",
    errors: [{ phase: "environment", code: "ENV_PREPARATION_FAILED" }] });
  expect(sessions).toHaveLength(1);
  expect(inferenceResult(record)?.steps).toMatchObject([
    { name: "performance", measurement: { summary: "performance" } },
    { name: "profiling", measurement: null, errors: [{ phase: "environment" }] },
  ]);
  expect(await readFile(join(attempt, "performance/outputs/harness.log"), "utf8")).toBe("performance");
});

test.each([
  [401, "MODEL_AUTH_FAILED", true],
  [403, "MODEL_AUTH_FAILED", true],
  [404, "MODEL_REQUEST_INVALID", false],
  [429, "NETWORK_FAILURE", false],
] as const)("start_profile HTTP %i applies the model service policy to queued points", async (status, code, stop) => {
  const value = await serviceFixture(2);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.writeHead(status).end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing service address");
  const measure = value.driver.runWorkload;
  value.driver.runWorkload = async (input, session, context) => {
    if (input.id === "c2") return measure(input, session, context);
    await captureServiceProfile({ exclusive: true, endpoint: `http://127.0.0.1:${address.port}/v1`, key: "", directory: value.root,
      destination: join(value.root, "trace"), collectorPython: "unused", exportTimeoutSeconds: 1, signal: context.signal },
      async () => { throw new Error("Unexpected measurement"); });
    throw new Error("Expected profile rejection");
  };
  const { records, pendingUnitIds } = await runEngine(value);
  expect(requests).toEqual(["/start_profile"]);
  expect(records[0]?.errors[0]).toMatchObject({ phase: "execute", code, details: { httpStatus: status } });
  expect(pendingUnitIds).toEqual(stop ? ["c2"] : []);
  expect(records.map(item => item.executionStatus)).toEqual(stop ? ["failed"] : ["failed", "completed"]);
});

test("an unrelated HTTP failure in execute does not stop the run as a model rejection", async () => {
  const value = await serviceFixture(2);
  const measure = value.driver.runWorkload;
  value.driver.runWorkload = async (input, session, context) => {
    if (input.id === "c1") throw new Error("Telemetry HTTP 401");
    return measure(input, session, context);
  };
  const { records } = await runEngine(value);
  expect(records[0]?.errors[0]?.code).not.toBe("MODEL_AUTH_FAILED");
  expect(records[1]?.executionStatus).toBe("completed");
});

test.each([200, 500])("a timed-out point waits for stop_profile (HTTP %s) before commit and further dispatch", async status => {
  const value = await serviceFixture(2);
  const { components, driver, root } = value;
  value.config.experiment.run.timeoutSeconds = 0.5;
  const events: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url === "/stop_profile") {
      await delay(150);
      events.push("stop");
      response.writeHead(status);
    }
    response.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing service address");
  const original = driver.runWorkload;
  driver.runWorkload = async (input, session, context) => {
    events.push("start " + input.id);
    if (input.id !== "c1") return original(input, session, context);
    try {
      await captureServiceProfile({ exclusive: true, endpoint: `http://127.0.0.1:${address.port}/v1`, key: "", directory: root,
        destination: join(root, "trace"), collectorPython: "unused", exportTimeoutSeconds: 1, signal: context.signal },
        () => delay(3000, undefined, { signal: context.signal }));
      throw new Error("Expected cancellation");
    } finally {
      await writeFile(join(context.paths.execution, "final.log"), "stopped");
      events.push("driver finished");
    }
  };
  const commit = components.store.commit.bind(components.store);
  components.store.commit = async (record, files) => {
    await commit(record, files);
    events.push("commit " + record.key.unitId);
  };
  const result = await runEngine(value);
  const [first] = result.records;
  expect(events).toEqual(["start c1", "stop", "driver finished", "commit c1", ...(status === 200 ? ["start c2", "commit c2"] : [])]);
  expect(first).toMatchObject({ executionStatus: "timed-out", cleanupStatus: status === 200 ? "cleaned" : "unconfirmed" });
  if (!first) throw new Error("Missing first point");
  const attempt = join(value.config.experiment.output.directory, result.run.runId, resultDirectory(result.run, first.key));
  const log = join(attempt, "performance/driver/final.log");
  if (status === 200) expect(await readFile(log, "utf8")).toBe("stopped");
  if (status === 500) {
    await expect(readFile(log)).rejects.toMatchObject({ code: "ENOENT" });
    expect(first.cleanup?.quarantine).toMatch(/\/arsi-/u);
    expect(first.errors).toContainEqual(expect.objectContaining({ phase: "cleanup", code: "CLEANUP_FAILED" }));
    expect(result.pendingUnitIds).toEqual(["c2"]);
  }
});

test("an unresponsive driver cannot hold the run forever or report a clean release", async () => {
  const { root, driver, components } = await serviceFixture();
  const controller = new AbortController();
  const release = Promise.withResolvers<void>();
  driver.runWorkload = async () => {
    controller.abort();
    await release.promise;
    throw controller.signal.reason;
  };
  await components.store.create(root, { ...storeRun, protocol: components.protocolIdentity, units: testUnits(["c1"]) }, {});
  const job = { runId: storeRun.runId, configFingerprint: storeRun.configFingerprint, unitId: "c1", attemptId: "attempt",
    ref: { id: "c1", recordKey: 1, dimensions: 1 } };
  try {
    const record = await runTask(onDemand(job), components, source, controller.signal, { cleanupTimeoutMs: 50 });
    expect(record).toMatchObject({ executionStatus: "cancelled", cleanupStatus: "unconfirmed" });
    expect(record.errors).toContainEqual(expect.objectContaining({ phase: "cleanup", code: "CLEANUP_TIMEOUT" }));
  } finally { release.resolve(); }
});

test("profiling decision failure leaves the sealed performance step usable", async () => {
  const { record, sessions, result } = await runPaired("local", "decision");
  expect(sessions).toHaveLength(1);
  expect(record.assessment.status).toBe("invalid");
  expect(record.errors).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("Profiling skipped") })]));
  expect(inferenceResult(record)?.steps).toMatchObject([{ errors: [], measurement: { summary: "performance" } }]);
  const metrics = new AgentXPerformanceMetrics();
  const first = await metrics.calculate(result);
  expect(first).toMatchObject({ points: [{ status: "partial", measurement: expect.any(Object),
    collections: [{ profiling: { status: "skipped" } }] }] });
  expect(await metrics.calculate(JSON.parse(JSON.stringify(result)))).toEqual(first);
});

test("pending performance units do not have a pass rate and on-demand preparation is timed once", async () => {
  const { record, result } = await runPaired("local");
  const elapsed = record.phaseDurationMs?.prepare;
  expect(elapsed).toEqual(expect.any(Number));
  expect(computeDuration(result).phases.prepare).toMatchObject({ count: 1, meanMs: elapsed });
  const pending = { ...result, run: { ...result.run, units: [...result.run.units,
    { id: "pending", directory: "pending", dimensions: null }] }, pendingUnitIds: ["pending"] };
  const metrics = await new SuccessRateMetrics().compute(pending);
  expect(metrics.value).toMatchObject({ applicable: false, pending: 1, rate: null, denominator: null });
  expect(metrics.files[0]?.status).toBe("not-applicable");
});
