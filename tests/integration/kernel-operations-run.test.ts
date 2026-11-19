import { readBenchmarkResult } from "../fixtures/workflow/benchmark-plan.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { safeTaskKey } from "../../src/core/artifacts/artifacts.js";
import { Evaluator } from "../../src/application/evaluator.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function runOperation(operation: "precision" | "bench", status: string, candidateMs: number | null) {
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
process.stdin.on("end", async () => {
  const request = JSON.parse(input);
  if (request.measurementWindow) {
    const { join } = require("node:path");
    const { existsSync } = require("node:fs");
    writeFileSync(join(request.measurementWindow, "start"), "");
    while (!existsSync(join(request.measurementWindow, "ready"))) await new Promise(r => setTimeout(r, 10));
    writeFileSync(join(request.measurementWindow, "end"), "");
  }
  const output = process.argv[process.argv.indexOf("--output") + 1];
  const result = { operation: request.operation, candidateSha256: request.candidateSha256, referenceKind: request.referenceKind,
    timingScope: request.operation === "bench" ? "triton-kernels" : "all-device-kernels",
    status: request.operation === "precision" && ${JSON.stringify(operation)} === "bench" ? "incorrect" : ${JSON.stringify(status)}, error: "", referenceMs: null, candidateMs: request.operation === "precision" ? null : ${JSON.stringify(candidateMs)}, speedup: null,
    request };
  const bytes = JSON.stringify(result);
  writeFileSync(output, bytes);
  process.stdout.write(bytes);
});
`, { mode: 0o755 });
  await writeFile(join(root, "tasks.json"), JSON.stringify({ tasks: [{ id: "candidate", problem: "problem.py", candidateRoot: "candidate",
    candidate: "candidate/kernel.py", files: ["candidate/helper.py"], referenceKind: "pytorch" }] }));
  const configPath = join(root, "experiment.yaml");
  await writeFile(configPath, JSON.stringify({ workflow: "benchmark.evaluate", output: { directory: "./results" }, with: {
    services: { default: { model: "unused", base_url: "http://localhost:1/v1", apiKeyEnv: "TEST_API_KEY" } },
    benchmark: { name: "kernel", config: { operation, manifest: "tasks.json", python: worker, seeds: [42], warmup: 7, repeat: 11 } },
  }
  }));
  const result = await readBenchmarkResult(await new Evaluator().run({ configPath, env: { TEST_API_KEY: "unused" } }));
  const native = JSON.parse(await readFile(join(result.runDirectory, `tasks/${safeTaskKey("candidate")}/attempts/${result.snapshot.records[0]!.key.attemptId}/verifier/kernel-result.json`), "utf8"));
  return { ...result, native, root, worker };
}

test.skipIf(process.platform === "win32").each([true, false])("YAML precision records correctness without performance (%s)", async passed => {
  const result = await runOperation("precision", passed ? "passed" : "incorrect", null);
  expect(result.snapshot.run.evaluationKind).toBe("quality");
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "completed", scoreStatus: "valid",
    verdict: { passed, score: passed ? 1 : 0, details: { operation: "precision", candidateMs: null, speedup: null } } });
  expect(result.native.request).toMatchObject({ operation: "precision", seeds: [42], warmup: 7, repeat: 11 });
  expect(Object.keys(result.native.request.hashes)).toContain("data/candidate/helper.py");
});

test.skipIf(process.platform === "win32")("YAML bench publishes only candidate timing and no correctness score", async () => {
  const result = await runOperation("bench", "completed", 0.125);
  expect(result.snapshot.run.evaluationKind).toBe("performance");
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "completed", scoreStatus: "not-applicable",
    verdict: { passed: null, details: { operation: "bench", candidateMs: 0.125, timingScope: "triton-kernels" } } });
  expect(result.snapshot.records[0]?.verdict).not.toHaveProperty("score");
  const report = await readFile(join(result.runDirectory, "report.md"), "utf8");
  expect(report).toContain("0.125");
  const metrics = JSON.parse(await readFile(join(result.runDirectory, "metrics.json"), "utf8"));
  expect(metrics.metrics.kernel).toMatchObject({ measured: 1, passed: 0, rows: [{ candidateMs: 0.125, speedup: null, passed: null }] });
});

test.skipIf(process.platform === "win32")("YAML bench rejects an invalid duration without turning it into a candidate zero score", async () => {
  const result = await runOperation("bench", "completed", 0);
  expect(result.snapshot.records[0]).toMatchObject({ executionStatus: "failed", scoreStatus: "not-applicable", verdict: { passed: null, details: { status: "unavailable" } } });
  expect(result.snapshot.records[0]?.errors).toEqual(expect.arrayContaining([expect.objectContaining({ phase: "verify" })]));
});


test.skipIf(process.platform === "win32")("editable Kernel timing uses the same candidate without a model or Solver", async () => {
  const prior = await runOperation("bench", "completed", 2.5);
  const configPath = join(prior.root, "measure.yaml");
  const { initializeWorkflow } = await import("../../src/application/workflow.js");
  const { parse, stringify } = await import("yaml");
  await initializeWorkflow("kernel.measure", configPath);
  const yaml = parse(await readFile(configPath, "utf8"));
  const [source, cases] = yaml.workflow.steps;
  source.config.manifest = "./tasks.json";
  cases.steps[0].config = { python: prior.worker, seeds: [42], warmup: 7, repeat: 11 };
  const patchPath = join(prior.root, "collector.yaml");
  await writeFile(patchPath, stringify([{ insert: [{ id: "sampler", name: resolve("tests/fixtures/workflow/measurement-plugin.mjs") }] }]));
  yaml.resources = { sampler: { use: "fixture.sampler", scope: "attempt" } };
  cases.steps[0].collectors = ["sampler"];
  cases.steps[1].config.fields = ["/candidateMs", "/request/seeds"];
  await writeFile(configPath, stringify(yaml));
  const sdk = new Evaluator();
  const measured = await sdk.run({ configPath, patchPath, env: {} });
  expect(measured.record.status, JSON.stringify(measured.record.errors)).toBe("completed");
  const raw = measured.record.artifacts.find(file => file.protocol === "arsi.collection-jsonl/v1");
  if (!raw) throw new Error("Missing raw measurement");
  const point = JSON.parse(await readFile(join(measured.runDirectory, raw.path), "utf8"));
  expect(point.collectors.sampler).toEqual({ counter: 33 });
  expect(point.values.candidateMs).toBe(prior.native.candidateMs);
  expect(point.values.request.hashes).toEqual(prior.native.request.hashes);
  expect(await readFile(measured.reportPath!, "utf8")).toContain("/request/seeds");
  expect((await sdk.run({ configPath, patchPath, env: {}, resume: measured.runId })).record.status).toBe("completed");
  const timing = cases.steps[0];
  cases.steps = [{ id: "precision", use: "kernel.precision", inputs: timing.inputs, config: { ...timing.config, requirePass: true } }, timing];
  const gateConfig = join(prior.root, "gated.yaml");
  await writeFile(gateConfig, stringify(yaml));
  const gated = await sdk.run({ configPath: gateConfig, patchPath, env: {} });
  expect(gated.record.status).toBe("failed");
  expect(gated.record.artifacts.some(file => file.protocol === "fixture.stopped/v1")).toBe(false);
  expect(gated.record.steps.flatMap(step => step.errors).some(error => error.message.includes("precision check failed"))).toBe(true);
  await writeFile(join(prior.root, "candidate/helper.py"), "def run(x): return 2*x\n");
  const changed = await sdk.run({ configPath, patchPath, env: {}, resume: measured.runId });
  expect(changed.record).toMatchObject({ status: "failed", errors: [expect.objectContaining({ message: expect.stringContaining("source changed") })] });
}, 60000);
