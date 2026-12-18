import { testUnits } from "../fixtures/results/units.js";
import { unitId } from "../../src/core/preparation/task-preparation.js";
import { PhaseTimeoutError } from "../../src/core/policies/phase-timeout.js";
import { classifyError } from "../../src/core/errors/classify.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RayResult } from "../../src/infrastructure/ray/client.js";
import type { RemoteJob } from "../../src/infrastructure/ray/protocol.js";
import type { AttemptSummary } from "../../src/core/contracts/result.js";
import { RayScheduler } from "../../src/plugins/schedulers/ray/scheduler.js";
import { LocalRunStore } from "../../src/plugins/stores/local.js";
import { storeRun, storeRecord } from "../fixtures/results/store-fixture.js";
import { computeSuccessRate } from "../../src/plugins/metrics/success-rate.js";

const bridge = vi.hoisted(() => ({ submit: vi.fn<(job: RemoteJob) => Promise<RayResult>>(),
  cleanupAttempt: vi.fn(async () => {}), cancel: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("../../src/infrastructure/ray/client.js", () => ({ RayClient: class {
  nodes = ["node"]; nodeSlots = { node: 2 }; slots = 2;
  start = async () => {};
  submit = bridge.submit; cleanupAttempt = bridge.cleanupAttempt; cancel = bridge.cancel; close = bridge.close;
} }));
vi.mock("../../src/infrastructure/provenance/package.js", () => ({ PACKAGE_RUNTIME_ID: "arsi-evaluator:package", loadPackageDigest: async () => `sha256:${"a".repeat(64)}` }));
vi.mock("../../src/infrastructure/transfer/https.js", () => ({ startTransferReceiver: async () => ({ url: "https://collector.invalid", close: async () => {} }) }));

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("TEST_RAY_TIMEOUT_TOKEN", "fixture-transfer-token"); });
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.unstubAllEnvs(); });
async function fixture(unitIds = ["a"], concurrency?: number, previous?: AttemptSummary[]) {
  const root = await mkdtemp(join(tmpdir(), "ray-timeout-outcomes-"));
  const store = new LocalRunStore();
  cleanups.push(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const certFile = join(root, "certificate.pem");
  await writeFile(certFile, "fixture");
  const run = { ...storeRun, units: testUnits(unitIds), pluginVersions: { "arsi-evaluator:package": `sha256:${"a".repeat(64)}` } };
  const safeConfig = {
    benchmark: { name: "fixture", config: {} }, environment: { name: "docker", config: { platform: "auto" } },
    protocol: "harness", runtimeSlot: "solver", components: { solver: { name: "fixture", config: {}, service: "default" } },
    run: { maxUnits: null, cleanupTimeoutSeconds: 120, unitIds, timeoutSeconds: 10, onError: "continue" },
    output: { directory: root },
  };
  await store.create(root, run, safeConfig);
  const scheduler = new RayScheduler({ endpoint: "local", pythonExecutable: "unused", startupTimeoutMs: 1000,
    ...(concurrency === undefined ? {} : { concurrency }),
    heartbeatTimeoutMs: 1000, cancelGraceMs: 1000,
    collector: { certFile, keyFile: certFile, tokenEnv: "TEST_RAY_TIMEOUT_TOKEN", host: "127.0.0.1", port: 0 } },
    { services: { default: { model: { name: "fixture", api: "openai-completions", provider: null, endpoint: null },
      auth: { value: "fixture-model-key", reference: null } } }, serviceName: "default", configDirectory: root, resolvePath: path => path });
  const log = vi.fn();
  if (previous) Object.assign(run, { remoteAttempts: previous.map(({ key }) => ({
    key, state: "collected", nodeId: "node", hostname: "original-host",
  })) });
  await scheduler.setup({ run, store, safeConfig, log }, new AbortController().signal);
  const job = { runId: run.runId, unitId: "a", attemptId: "first", unit: { id: "a", directory: "a", dimensions: null }, ref: { id: "a", recordKey: "a" }, configFingerprint: run.configFingerprint };
  const execute = async () => {
    const records = [];
    const jobs = unitIds.map(unitId => ({ ...job, unitId, unit: { id: unitId, directory: unitId, dimensions: null }, ref: { id: unitId, recordKey: unitId } }));
    for await (const record of scheduler.executeReady((async function* () { yield* jobs; })(), async () => { throw new Error("Ray must not call coordinator executor"); }, new AbortController().signal)) records.push(record);
    return records;
  };
  const prepare = async () => scheduler.prepareUnits(unitIds.map(unitId => ({ ...job, unitId, unit: { id: unitId, directory: unitId, dimensions: null }, ref: { id: unitId, recordKey: unitId } })), {
    units: unitIds.map(id => ({ id, input: { id, prompt: "question" }, verification: {},
      solveEnv: { workdir: ".", image: null, initialFiles: [], runtime: [] }, verifyEnv: null, transfer: null })),
    policy: { version: "1", source: "fixture" }, preparation: { defaultTimeoutSeconds: 60 },
  }, { previous: [], sensitiveValues: [], onError: "continue", store, prepareUnit: async () => { throw new Error("Coordinator cannot prepare node resources"); } }, new AbortController().signal);
  return { store, execute, scheduler, log, prepare, job };
}

test("Ray recovers an already scored unit without scheduling a replacement and rejects unrelated workers", async () => {
  const key = { runId: storeRun.runId, unitId: "a", attemptId: "uncertain" };
  const record = storeRecord(key);
  record.cleanupStatus = "unconfirmed";
  const { scheduler, job, store } = await fixture(["a"], 1, [{ key, record, ordinal: 1, allocatedAt: storeRun.startedAt }]);
  const recover = () => scheduler.recoverAttempts([key], new AbortController().signal, new Map([["a", job]]));
  bridge.submit.mockImplementationOnce(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "RAY_WORKER_LOST" }));
  await expect(recover()).rejects.toThrow(/did not confirm/);
  const proof = { key, providers: ["environment/docker"], resources: [], nodeId: "node", hostname: "original-host" };
  for (const hostname of ["another-host", "original-host"]) {
    bridge.submit.mockImplementationOnce(async remote => ({ type: "recovered", attemptId: remote.job.attemptId,
      result: { nodeId: "node", hostname, recovery: proof } }));
  }
  await expect(recover()).rejects.toThrow(/did not confirm/);
  expect(await recover()).toEqual([proof]);
  expect(bridge.submit.mock.calls.every(([remote]) => remote.recovery?.key.attemptId === key.attemptId)).toBe(true);
  expect(await store.listAttempts()).toEqual([]);
});

test("acknowledged non-network node failure is cleaned and never retried by the scheduler", async () => {
  const { store, execute } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "RAY_WORKER_LOST", originalName: "RayTaskError", retired: true }));
  const result = await execute();
  expect(bridge.submit).toHaveBeenCalledTimes(1);
  expect(bridge.cleanupAttempt).toHaveBeenCalledTimes(1);
  expect((await store.listAttempts()).map(attempt => attempt.record?.executionStatus)).toEqual(["failed"]);
  expect(result[0]?.executionStatus).toBe("failed");
});

test("lost worker with unconfirmed process exit is invalid and cannot blindly retry", async () => {
  const { store, execute } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "RAY_WORKER_LOST", originalName: "WorkerCrashedError", retired: false }));
  const result = await execute();
  expect(bridge.submit).toHaveBeenCalledTimes(1);
  expect(bridge.cleanupAttempt).not.toHaveBeenCalled();
  expect(result[0]?.errors).toContainEqual(expect.objectContaining({ code: "CLEANUP_TIMEOUT" }));
  expect((await store.snapshot()).pendingUnitIds).toEqual([]);
});

test("a worker's explicit preparation error is preserved and never retried", async () => {
  const { execute } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "ENV_ARCH_UNSUPPORTED", retired: true }));
  const result = await execute();
  expect(bridge.submit).toHaveBeenCalledTimes(1);
  expect(result[0]?.errors[0]).toMatchObject({ code: "ENV_ARCH_UNSUPPORTED", retryable: false, action: "finalize" });
});

test("Ray batch preparation preserves a worker architecture failure code", async () => {
  const { prepare, store } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "ENV_ARCH_UNSUPPORTED", retired: true }));
  await prepare();
  expect((await store.snapshot()).run.preparationRounds?.[0]?.units?.[0]?.failure).toMatchObject({ code: "ENV_ARCH_UNSUPPORTED" });
  expect(bridge.submit).toHaveBeenCalledTimes(1);
});

test("Ray preparation records elapsed time even if the wall clock moves backwards", async () => {
  const { prepare, store } = await fixture();
  const wall = Date.now;
  const now = vi.spyOn(Date, "now");
  try {
    bridge.submit.mockImplementation(async remote => {
      now.mockImplementation(() => wall() - 60_000);
      return { type: "prepared", attemptId: remote.job.attemptId,
        result: { preparationDigest: "a".repeat(64), nodeId: "node", hostname: "host" } };
    });
    await prepare();
    const task = (await store.snapshot()).run.preparationRounds?.[0]?.units?.[0];
    expect(task?.status).toBe("ready");
    expect(task?.durationMs).toBeGreaterThanOrEqual(0);
    expect(task?.queueDurationMs).toBeGreaterThanOrEqual(0);
  } finally { now.mockRestore(); }
});

test("Ray shows a worker emulation warning without failing preparation", async () => {
  const { prepare, log } = await fixture();
  const warning = "QEMU 模拟可能产生性能损耗";
  bridge.submit.mockImplementation(async remote => ({ type: "prepared", attemptId: remote.job.attemptId,
    result: { preparationDigest: "a".repeat(64), nodeId: "node", hostname: "host", warnings: [warning] } }));
  await prepare();
  expect(log).toHaveBeenCalledWith(`[warn] [environment] a: ${warning}`);
  expect(bridge.submit).toHaveBeenCalledTimes(1);
});

test("Ray preparation entry records the node barrier without materializing on the coordinator", async () => {
  const { scheduler, store } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "prepared", attemptId: remote.job.attemptId,
    result: { preparationDigest: "a".repeat(64), nodeId: "node", hostname: "host" } }));
  const task = { id: "a", input: { id: "a", prompt: "question" }, verification: {},
    solveEnv: { workdir: ".", image: null, initialFiles: [], runtime: [] }, verifyEnv: null, transfer: null };
  const plan = { units: [task], policy: { version: "1", source: "fixture" }, preparation: { defaultTimeoutSeconds: 60  }};
  const prepareUnit = vi.fn(async () => { throw new Error("Coordinator cannot prepare node resources"); });
  const prepared = await scheduler.prepareUnits([
    { runId: "run-1", unitId: "a", attemptId: "first", unit: { id: "a", directory: "a", dimensions: null }, ref: { id: "a", recordKey: "a" }, configFingerprint: "config-hash" },
  ], plan, { previous: [], sensitiveValues: [], store, prepareUnit }, new AbortController().signal);
  expect(prepared.units).toEqual([task]);
  expect(prepareUnit).not.toHaveBeenCalled();
  expect((await store.snapshot()).run.preparationRounds?.[0]).toMatchObject({ status: "ready",
    placements: [{ unitId: "a", nodeId: "node", digest: "a".repeat(64) }] });
});

test.each([
  { preparation: undefined, execution: undefined, expected: 2 },
  { preparation: undefined, execution: 1, expected: 1 },
  { preparation: 4, execution: 1, expected: 2 },
])("Ray preparation $preparation with execution $execution respects its node limit", async ({ preparation: concurrency, execution, expected }) => {
  const { scheduler, store } = await fixture(["a", "b", "c"], execution);
  const jobs = ["a", "b", "c"].map(unitId => ({ runId: "run-1", unitId, attemptId: `first-${unitId}`,
    unit: { id: unitId, directory: unitId, dimensions: null }, ref: { id: unitId, recordKey: unitId }, configFingerprint: "config-hash" }));
  const plan = { units: jobs.map(job => ({ id: job.unitId, input: { id: job.unitId, prompt: "question" }, verification: {},
    solveEnv: { workdir: ".", image: null, initialFiles: [], runtime: [] }, verifyEnv: null, transfer: null })),
    policy: { version: "1", source: "fixture" }, preparation: { defaultTimeoutSeconds: 60  }};
  const gates = new Map(jobs.map(job => [job.unitId, Promise.withResolvers<void>()]));
  const started: string[] = [];
  let active = 0, maximum = 0, settled = false;
  bridge.submit.mockImplementation(async remote => {
    started.push(remote.job.unitId);
    maximum = Math.max(maximum, ++active);
    try { await gates.get(remote.job.unitId)!.promise; } finally { active--; }
    return { type: "prepared", attemptId: remote.job.attemptId,
      result: { preparationDigest: "a".repeat(64), nodeId: "node", hostname: "host" } };
  });
  const running = scheduler.prepareUnits(jobs, plan, { previous: [], sensitiveValues: [], store,
    ...(concurrency === undefined ? {} : { settings: { mode: "batch", concurrency } }),
    prepareUnit: async task => task,
  }, new AbortController().signal).finally(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(started).toHaveLength(expected));
    expect(settled).toBe(false);
    if (expected === 2) {
      gates.get("b")!.resolve();
      await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]));
      gates.get("c")!.resolve();
    }
    expect(settled).toBe(false);
  } finally { for (const gate of gates.values()) gate.resolve(); }
  expect((await running).units?.map(task => unitId(task))).toEqual(["a", "b", "c"]);
  expect(maximum).toBe(expected);
  expect((await store.snapshot()).run.preparationRounds?.[0]?.concurrency ?? 1).toBe(maximum);
});

test("Ray rejects lookahead in batch mode", async () => {
  const { scheduler, store } = await fixture();
  await expect(scheduler.prepareUnits([], { units: [], policy: { version: "1", source: "fixture" }, preparation: { defaultTimeoutSeconds: 60  }},
    { previous: [], sensitiveValues: [], store, settings: { mode: "batch", concurrency: 2, lookahead: 2 }, prepareUnit: async task => task },
    new AbortController().signal)).rejects.toThrow("Ray batch preparation does not accept lookahead");
});

test.each([true, false])("a collected Ray Agent timeout is terminal without retry (task lookup %s)", async fast => {
  const { store, execute } = await fixture();
  if (!fast) Object.defineProperty(store, "remoteUnitResult", { value: undefined });
  const snapshot = vi.spyOn(store, "snapshot");
  bridge.submit.mockImplementation(async remote => {
    const key = { runId: remote.job.runId, unitId: remote.job.unitId, attemptId: remote.job.attemptId };
    const record = { ...storeRecord(key), executionStatus: "timed-out" as const, assessment: { status: "valid" as const, passed: false, score: 0 },
      result: { schema: "harness.result", version: 1, payload: { solve: null, verdict: null } },
      errors: [classifyError(new PhaseTimeoutError("execute", "solve time exhausted", { code: "SOLVER_AGENT_TIMEOUT" }), { phase: "execute", stage: "solve", service: "model" })] };
    await store.commit(record, { schemaVersion: 3, files: [], missing: [] });
    await store.updateRemoteAttempt!({ key, state: "collected", receipt: "receipt", transferId: "transfer" });
    return { type: "result", attemptId: key.attemptId,
      result: { nodeId: "node", hostname: "host", receipt: { schemaVersion: 1, accepted: true, key, receipt: "receipt", transferId: "transfer", manifestDigest: "a".repeat(64) } } };
  });
  const result = await execute();
  expect(snapshot).toHaveBeenCalledTimes(fast ? 0 : 1);
  expect(bridge.submit).toHaveBeenCalledTimes(1);
  expect(bridge.cleanupAttempt).not.toHaveBeenCalled();
  expect(result[0]).toMatchObject({ executionStatus: "timed-out", });
});


test("Ray keeps auto unresolved for the worker and preserves parallel scores after an architecture failure", async () => {
  const { store, execute } = await fixture(["a", "b"]);
  bridge.submit.mockImplementation(async remote => {
    expect(remote.safeConfig.environment).toEqual({ name: "docker", config: { platform: "auto" } });
    if (remote.job.unitId === "b") return { type: "failed", attemptId: remote.job.attemptId, code: "ENV_ARCH_UNSUPPORTED", retired: true };
    const key = { runId: remote.job.runId, unitId: remote.job.unitId, attemptId: remote.job.attemptId };
    await store.commit(storeRecord(key), { schemaVersion: 3, files: [], missing: [] });
    await store.updateRemoteAttempt!({ key, state: "collected", receipt: "receipt", transferId: "transfer" });
    return { type: "result", attemptId: key.attemptId, result: { nodeId: "node", hostname: "host",
      receipt: { schemaVersion: 1, accepted: true, key, receipt: "receipt", transferId: "transfer", manifestDigest: "a".repeat(64) } } };
  });
  const results = await execute();
  expect(bridge.submit).toHaveBeenCalledTimes(2);
  expect(results.find(record => record.key.unitId === "a")).toMatchObject({ executionStatus: "completed", result: { payload: { verdict: { score: 1 } } } });
  expect(results.find(record => record.key.unitId === "b")).toMatchObject({ executionStatus: "failed", assessment: { status: "unavailable" },
    errors: [expect.objectContaining({ code: "ENV_ARCH_UNSUPPORTED", retryable: false })] });
  expect(await store.listAttempts()).toHaveLength(2);
  expect(computeSuccessRate(await store.snapshot())).toMatchObject({ denominator: 1, invalid: 1, rate: 1 });
});


test("Ray returns structured network evidence only after retirement and cleanup", async () => {
  const { execute } = await fixture();
  bridge.submit.mockImplementation(async remote => ({ type: "failed", attemptId: remote.job.attemptId, code: "NETWORK_FAILURE", retired: true,
    network: { networkStage: "docker-pull", networkReason: "connection-interrupted", networkEvidence: "ECONNRESET" } }));
  const results = await execute();
  expect(results[0]?.errors[0]).toMatchObject({ code: "NETWORK_FAILURE", details: { networkStage: "docker-pull", networkEvidence: "ECONNRESET" } });
  expect(bridge.cleanupAttempt).toHaveBeenCalledTimes(1);
  expect(bridge.submit).toHaveBeenCalledTimes(1);
});
