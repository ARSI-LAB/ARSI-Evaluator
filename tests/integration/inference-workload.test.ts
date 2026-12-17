import { isWorkloadBenchmark } from "../../src/domains/inference-engine/contracts.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { exportConfig } from "../../src/config/export.js";
import { parseUserConfig, resolveConfig } from "../../src/config/public-experiment.js";
import { createBenchmark } from "../../src/application/plugins/create-components.js";
import { openPluginRegistry } from "../../src/application/plugins/open-registry.js";
import { initializeExperiment } from "../../src/application/benchmarks.js";
import { inspectExperiment } from "../../src/application/inspection.js";

const target = { service: { model: "vision", base_url: "http://localhost:9000/v1", api_key: "${WORKLOAD_TEST_KEY}", traceDirectory: "/traces", ssh: "serving" },
  load: { ssh: "load", tokenizer: "/models/vl", aisbench: { pythonExecutable: "/env/bin/python", version: "3.1.0" }, data: { mmmuParquetDir: "/datasets/MMMU" } } };

test("one target expands structured and native workloads, rejects legacy selectors and detects conflicting fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inference-workload-"));
  const registry = await openPluginRegistry();
  try {
    const file = join(dir, "experiment.yaml");
    await writeFile(join(dir, "targets.yaml"), stringify({ targets: { blue: target } }));
    async function load({ name, config, scenario, ...evaluation }: { name: string; config?: object; scenario?: string; [key: string]: unknown }) {
      await writeFile(file, stringify({ protocol: "infer-engine", evaluation: { target: "blue", ...evaluation }, benchmark: { name, config, scenario } }));
      return (await loadConfig(file, {}, { WORKLOAD_TEST_KEY: "fixture-reference" }, { registry })).experiment;
    }
    const request = { name: "aisbench", concurrency: [1, 8], profiling: { exclusive: true }, collect: "all" };
    const named = await load({ ...request, workload: { type: "dataset", dataset: "textvqa_gen_base64", requests: 8 } });
    expect(named.benchmark).toMatchObject({ name: "aisbench",
      config: { datasets: "textvqa_gen_base64", dataCount: 8, concurrency: [1, 8], measurementMode: "all", profiling: { serviceNode: "serving" } } });
    const paced = await load({ ...request, workload: { type: "dataset", dataset: "gsm8k_gen", inputTokens: 1024,
      outputTokens: 128, requests: 4, requestRate: 2, warmups: 2 } });
    expect(paced.benchmark.config).toMatchObject({ datasets: "gsm8k_gen", datasetInputTokens: 1024,
      maxOutputTokens: 128, dataCount: 4, concurrency: [1, 8], fixedLengthWarmups: 2, requestRate: 2 });
    await expect(load({ name: "aisbench", scenario: "native" })).rejects.toThrow("benchmark.scenario");
    const generated = await load({ ...request, workload: { type: "synthetic-multimodal", images: "single_1080p", textTokens: 32, requests: 8 } });
    expect(generated.benchmark.config.multimodalGeneration).toEqual({ mmmuParquetDir: "/datasets/MMMU", textTokens: 32, imageScenario: "single_1080p" });
    const synthetic = await load({ ...request, workload: { type: "synthetic-text", inputTokens: 64, outputTokens: 8, requests: 16 } });
    expect(synthetic.benchmark.config).toMatchObject({ syntheticText: true, syntheticWorkload: { inputLength: 64, outputLength: 8 }, dataCount: 16 });
    const data = await load({ name: "aisbench", workload: { type: "synthetic-multimodal", action: "prepare", textTokens: 64, requests: 8 } });
    expect(data.benchmark).toMatchObject({ config: { multimodalAction: "prepare" } });
    const replay = await load({ name: "agentx", workload: { type: "replay", traces: 8 }, concurrency: [1,8] });
    expect(replay.benchmark.config).toMatchObject({ measurementMode: "performance", mode: "replay", traceCount: 8 });
    const args = ["--models", "vllm_api_stream_chat", "--datasets", "textvqa_gen_base64", "--debug", "--debug"];
    expect((await load({ name: "aisbench", workload: { type: "native", args } })).benchmark.config).toMatchObject({ nativeArgs: args, nativeConcurrency: true });
    expect((await inspectExperiment({ file, overrides: {} })).document.invocation).toMatchObject({ arguments: args, concurrency: "configured" });
    const fileConfig = await load({ name: "aisbench", workload: { type: "native", file: "./benchmark.py", args: ["--debug"] } });
    expect(fileConfig.benchmark.config).toMatchObject({ configFile: "./benchmark.py", nativeArgs: ["--debug"], nativeConcurrency: true });
    await expect(load({ name: "agentx", workload: { type: "replay", traces: 8 }, config: { mode: "standard" } })).rejects.toThrow("benchmark.config.mode");
    await expect(load({ ...request, workload: { type: "native", file: "./myconfig.py" } })).rejects.toThrow("service binding");
  } finally {
    try { await registry.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("protocol validation precedes target I/O and names the field to change", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mode-validation-"));
  const file = join(directory, "experiment.yaml");
  const registry = await openPluginRegistry();
  const infer = { protocol: "infer-engine", benchmark: { name: "aisbench" }, evaluation: { target: "missing", workload: { type: "dataset", dataset: "gsm8k_gen" } } };
  const cases: [object, string][] = [
    ...["aisbench", "agentx", "kernel"].map((name): [object, string] => [{ benchmark: name, protocol: "harness" }, "requires protocol: " + (name === "kernel" ? "operator" : "infer-engine")]),
    [{ benchmark: "gsm8k", evaluation: { workload: { type: "dataset" } } }, "workload"],
    [{ ...infer, run: { maxUnits: 1 } }, "run.maxUnits"],
    [{ ...infer, scheduler: { concurrency: 8 } }, "scheduler.concurrency"],
    [{ ...infer, benchmark: { ...infer.benchmark, config: { measurementMode: "all" } } }, "benchmark.config.measurementMode"],
    [{ ...infer, evaluation: { target: "missing", workload: { type: "synthetic-multimodal", action: "validate" }, collect: "performance" } }, "evaluation.collect"],
    [{ protocol: "operator", services: {}, benchmark: "kernel" }, "services"],
  ];
  try {
    for (const [document, field] of cases) {
      await writeFile(file, stringify(document));
      await expect(loadConfig(file, {}, {}, { registry })).rejects.toThrow(field);
    }
  } finally { await registry.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("named targets, inline targets and the SDK resolve the same workload; exported overrides stay reloadable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "target-export-"));
  const file = join(directory, "study.yaml");
  const registry = await openPluginRegistry();
  const env = { WORKLOAD_TEST_KEY: "original-private-key", NEW_KEY: "replacement-private-key" };
  const settings = { protocol: "infer-engine", benchmark: "aisbench", evaluation: { workload: { type: "dataset", dataset: "gsm8k_gen" } } };
  try {
    await writeFile(join(directory, "targets.yaml"), stringify({ targets: { blue: target } }));
    await writeFile(file, stringify({ ...settings, evaluation: { ...settings.evaluation, target: "blue" } }));
    const overrides = { endpoint: "https://elsewhere.invalid/v1", model: "other", apiKeyEnv: "NEW_KEY" };
    const named = await loadConfig(file, overrides, env, { registry });
    await writeFile(file, stringify({ ...settings, evaluation: { ...settings.evaluation, target } }));
    const inline = await loadConfig(file, overrides, env, { registry });
    expect(named.experiment).toEqual(inline.experiment);
    expect(named.experiment.benchmark.config).toMatchObject({ concurrency: [1], measurementMode: "performance" });
    const sdk = resolveConfig(file, parseUserConfig({ ...settings, evaluation: { ...settings.evaluation, target } }), registry.ctx.evaluator.configCatalog(), overrides);
    expect(sdk.benchmark).toEqual(inline.experiment.benchmark);
    const exported = exportConfig(named);
    expect(exported).toHaveProperty("evaluation.target.service.api_key", "${NEW_KEY}");
    expect(JSON.stringify(exported)).not.toContain(env.NEW_KEY);
    const copy = join(directory, "exported.yaml");
    await writeFile(copy, stringify(exported));
    expect((await loadConfig(copy, {}, env, { registry })).experiment).toEqual(named.experiment);
    for (const name of ["agentx", "aisbench", "kernel"]) {
      const init = join(directory, name + ".yaml");
      await initializeExperiment(registry, name, init);
      await writeFile(join(directory, "targets.yaml"), stringify({ targets: { "my-target": target } }));
      const loaded = await loadConfig(init, {}, env, { registry });
      expect(loaded.experiment.protocol).toBe(name === "kernel" ? "operator" : "infer-engine");
    }
  } finally { await registry.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("each public collect mode prepares the same one or two passes at c1 and c8 across tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "measurement-passes-"));
  const file = join(dir, "experiment.yaml");
  const registry = await openPluginRegistry();
  const signal = new AbortController().signal;
  try {
    await writeFile(join(dir, "traces.jsonl"), '{"id":"fixture"}\n');
    for (const name of ["agentx", "aisbench"]) {
      const load = name === "agentx" ? { workload: { type: "replay", traces: 8 }, config: { localPath: dir, cacheDir: join(dir, "cache") } }
        : { workload: { type: "dataset", dataset: "textvqa_gen_base64", requests: 16 } };
      for (const collect of ["performance", "profiling", "all"]) {
        await writeFile(file, stringify({ protocol: "infer-engine", benchmark: { name, config: load.config }, evaluation: { target, workload: load.workload, concurrency: [1, 8], ...(collect !== "performance" && { profiling: { exclusive: true } }), collect } }));
        const config = await loadConfig(file, {}, { WORKLOAD_TEST_KEY: "fixture-key" }, { registry });
        const benchmark = await createBenchmark(registry, config, dir);
        if (!isWorkloadBenchmark(benchmark)) throw new Error("Unexpected benchmark contract");
        const source = await benchmark.resolveSource(null, signal);
        const points = [];
        for await (const ref of benchmark.enumerate(source, signal)) {
          points.push(ref.dimensions);
          const task = await benchmark.prepare(ref, source, signal);
          expect(task.steps?.map(step => step.name) ?? [task.artifactDirectory?.name]).toEqual(
            collect === "all" ? ["performance", "profiling"] : [collect]);
        }
        expect(points).toEqual([1, 8]);
      }
    }
  } finally { await registry.dispose(); await rm(dir, { recursive: true, force: true }); }
});
