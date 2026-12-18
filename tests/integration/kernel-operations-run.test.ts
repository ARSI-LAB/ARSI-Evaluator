import { operatorResult } from "../../src/domains/operator/benchmarks/protocol.js";
import { KernelBenchmark, parseKernelConfig } from "../../src/domains/operator/benchmarks/kernel/index.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { unitDigest } from "../../src/core/artifacts/artifacts.js";
import { rebuildReport } from "../../src/application/report/index.js";
import { Evaluator } from "../../src/application/evaluator.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function prepareOperation(operation: "precision" | "bench" | "full-call" | undefined, status: string, candidateMs: number | null,
  mixed?: "abort" | "continue") {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/kernel-operation-"));
  roots.push(root);
  await mkdir(join(root, "candidate"));
  await writeFile(join(root, "problem.py"), "class Model: pass\n");
  await writeFile(join(root, "candidate/kernel.py"), "from helper import run\nkernel_function = run\n");
  await writeFile(join(root, "candidate/helper.py"), "def run(x): return x\n");
  const worker = join(root, "worker.cjs");
  await writeFile(worker, `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  const output = process.argv[process.argv.indexOf("--output") + 1];
  const result = { operation: request.operation, candidateSha256: request.candidateSha256, referenceKind: request.referenceKind,
    timingScope: request.operation === "bench" ? "triton-kernels" : "all-device-kernels",
    status: ${JSON.stringify(status)}, error: "", referenceMs: null, candidateMs: ${JSON.stringify(candidateMs)}, speedup: null,
    request };
  if (request.operation === "full-call") {
    result.timingScope = "all-invocations-npu-events";
    result.fullCall = { caseId: request.caseId, seed: request.seeds[0], warmup: request.warmup, repeat: request.repeat,
      atol: request.atol, rtol: request.rtol, invocationIds: ["i0"], precisionPassed: true,
      replaySha256: request.hashes[request.replay], samplesMs: Array(request.repeat).fill(result.candidateMs), meanMs: result.candidateMs,
      environment: { python: "v", torch: "v", torchNpu: "v", triton: null, cann: "v", driver: "v", device: "npu", visibleDevices: "0" } };
  }
  const bytes = JSON.stringify(result);
  writeFileSync(output, bytes);
  process.stdout.write(bytes);
});
`, { mode: 0o755 });
  if (operation === "full-call") await writeFile(join(root, "replay.py"), "# synthetic adapter");
  const tasks = (mixed ? ["first", "missing-replay", "last"] : ["candidate"]).map(id => ({
    id, problem: "problem.py", candidateRoot: "candidate", candidate: "candidate/kernel.py", files: ["candidate/helper.py"],
    ...(operation === "full-call" && id !== "missing-replay" ? { replay: "replay.py" } : {}), referenceKind: "pytorch",
  }));
  await writeFile(join(root, "tasks.json"), JSON.stringify({ tasks }));
  const configPath = join(root, "experiment.yaml");
  await writeFile(configPath, JSON.stringify({
    protocol: "operator",
    ...(mixed && { run: { onError: mixed } }),
    benchmark: { name: "kernel", config: { operation, manifest: "tasks.json", python: worker, seeds: [42], warmup: 7, repeat: 11 } },
    output: { directory: "./results" },
  }));
  return configPath;
}

test.skipIf(process.platform === "win32").each(["continue", "abort"] as const)(
  "full-call isolates a missing replay according to run.onError=%s", async onError => {
    const configPath = await prepareOperation("full-call", "passed", 1.25, onError);
    const result = await new Evaluator().run({ configPath, env: {} });
    if (result.kind !== "local") throw new Error("expected local run");
    const { records, pendingUnitIds, run } = result.snapshot;
    expect(run.status).toBe("error");
    expect(records.find(record => record.key.unitId === "missing-replay")).toMatchObject({
      executionStatus: "failed", assessment: { status: "unavailable" },
      errors: [{ code: "TASK_DATA_INVALID", phase: "prepare", message: expect.stringContaining("replay") }],
    });
    const valid = ["first", "last"];
    expect(records.filter(record => record.assessment.status === "valid").map(record => record.key.unitId).sort())
      .toEqual(onError === "continue" ? valid : []);
    expect(pendingUnitIds).toEqual(onError === "continue" ? [] : valid);
  });

test("changing a locked kernel input invalidates the entire plan even with a task-local error", async () => {
  const root = dirname(await prepareOperation("full-call", "passed", 1.25, "continue"));
  const benchmark = new KernelBenchmark(parseKernelConfig({ operation: "full-call", manifest: join(root, "tasks.json") }));
  const signal = new AbortController().signal;
  const source = await benchmark.resolveSource(null, signal);
  const refs = [];
  for await (const ref of benchmark.enumerate(source, signal)) refs.push(ref);
  await writeFile(join(root, "candidate/helper.py"), "def run(x): return x + 1\n");
  await expect(benchmark.planRun(refs, source, signal)).rejects.toThrow(/source changed/i);
});

async function runOperation(...args: Parameters<typeof prepareOperation>) {
  const configPath = await prepareOperation(...args);
  const result = await new Evaluator().run({ configPath, env: {} });
  if (result.kind !== "local") throw new Error("expected local run");
  expect(result.snapshot.records[0]?.result?.payload).not.toHaveProperty("solve");
  expect(result.snapshot.run.protocol).toMatchObject({ name: "operator", root: "kernels" });
  const native = JSON.parse(await readFile(join(result.runDirectory, `kernels/candidate/attempts/${result.snapshot.records[0]!.key.attemptId}/${args[0] === "precision" || args[0] === undefined ? "correctness" : "performance"}/result.json`), "utf8"));
  return { ...result, native };
}

test.skipIf(process.platform === "win32").each([true, false])("YAML precision records correctness without performance (%s)", async passed => {
  const result = await runOperation("precision", passed ? "passed" : "incorrect", null);
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" },
    result: { payload: { passed, score: passed ? 1 : 0, details: { operation: "precision", candidateMs: null, speedup: null } } } });
  expect(result.native.request).toMatchObject({ operation: "precision", seeds: [42], warmup: 7, repeat: 11 });
  expect(Object.keys(result.native.request.hashes)).toContain("data/candidate/helper.py");
});

test.skipIf(process.platform === "win32")("YAML bench publishes only candidate timing and no correctness score", async () => {
  const result = await runOperation("bench", "completed", 0.125);
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" },
    result: { payload: { passed: null, details: { operation: "bench", candidateMs: 0.125, timingScope: "triton-kernels" } } } });
  expect(operatorResult(result.snapshot.records[0]!)).not.toHaveProperty("score");
  const report = await readFile(join(result.runDirectory, "report.md"), "utf8");
  expect(report).toContain("0.125");
  const metrics = JSON.parse(await readFile(join(result.runDirectory, "metrics/performance/latency.json"), "utf8"));
  expect(metrics.data).toMatchObject({ measured: 1, passed: 0, rows: [{ candidateMs: 0.125, speedup: null, passed: null }] });
});

test.skipIf(process.platform === "win32")("YAML bench rejects an invalid duration without turning it into a candidate zero score", async () => {
  const result = await runOperation("bench", "completed", 0);
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "failed", assessment: { status: "invalid" },
    result: { payload: { passed: null, details: { status: "unavailable" } } } });
  expect(result.snapshot.records[0]?.errors).toEqual(expect.arrayContaining([expect.objectContaining({ phase: "execute", stage: "evaluate" })]));
});

test.skipIf(process.platform === "win32")("omitting operation evaluates a local candidate and rebuilds its report without a service", async () => {
  const result = await runOperation(undefined, "incorrect", null);
  expect(result.native.request.operation).toBe("evaluate");
  expect(operatorResult(result.snapshot.records[0]!)).toMatchObject({ score: 0, passed: false });
  const file = join(result.runDirectory, "report.md");
  const report = await readFile(file, "utf8");
  await rm(file);
  await rebuildReport(result.runDirectory);
  expect(await readFile(file, "utf8")).toBe(report);
});

test.skipIf(process.platform === "win32")("YAML full-call saves a locked replay and reports valid precision and complete-round latency", async () => {
  const result = await runOperation("full-call", "passed", 1.25);
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" },
    result: { payload: { passed: true, details: { fullCall: { meanMs: 1.25, invocationIds: ["i0"] } } } } });
  expect(result.native.request.hashes[result.native.request.replay]).toMatch(/^[0-9a-f]{64}$/);
  const metrics = JSON.parse(await readFile(join(result.runDirectory, "metrics/performance/latency.json"), "utf8"));
  expect(metrics.data).toMatchObject({ measured: 1, passed: 1, rows: [{ valid: true, candidateMs: 1.25, speedup: null }] });
  expect(await readFile(join(result.runDirectory, "report.md"), "utf8")).toContain("Full-call");
});
