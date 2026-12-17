import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap, driverContract, runEngine, fingerprintConfig, loadConfig, rebuildReport } from "arsi-evaluator";

const [scenario, directory] = process.argv.slice(2);
assert(directory, "usage: consumer.mjs <scenario> <directory>");
process.env.EVALUATOR_RUN_INDEX_DIR = join(directory, "run-index");
const experiment = join(directory, "experiment.yaml");
const networkConfigPath = join(directory, "network.json");
await writeFile(networkConfigPath, "{}\n");
process.env.EVALUATOR_NETWORK_CONFIG = networkConfigPath;
const guard = new URL("./no-external.mjs", import.meta.url).href;

async function hostCli() {
  let root = dirname(fileURLToPath(import.meta.resolve("arsi-evaluator")));
  while (true) {
    try {
      const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      if (metadata.name === "arsi-evaluator") return resolve(root, metadata.bin["arsi-evaluator"]);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const parent = dirname(root);
    assert.notEqual(parent, root, "Host package metadata must expose its installed CLI");
    root = parent;
  }
}

async function cli(args, success = true) {
  try {
    const executable = await hostCli();
    const result = await new Promise((resolveResult, reject) => {
      execFile(process.execPath, ["--import", guard, executable, ...args], {
        cwd: directory, timeout: 30000, encoding: "utf8", env: process.env,
      }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolveResult({ stdout, stderr });
      });
    });
    assert(success, `CLI unexpectedly accepted ${args.join(" ")}`);
    return result.stdout + result.stderr;
  } catch (error) {
    if (success || !Number.isInteger(error.code)) throw error;
    return error.stdout + error.stderr;
  }
}

const config = {
  output: { directory: join(directory, "results") },
  protocol: "infer-engine",
  benchmark: { name: "aisbench" }, evaluation: { target: { service: { model: "fixture", base_url: "http://127.0.0.1:1/v1", api_key: "${AISBENCH_OFFLINE_KEY}" },
    load: { ssh: { host: "fixture.invalid", user: "benchmark", identityFile: "missing-identity" }, tokenizer: "/missing/tokenizer",
      aisbench: { pythonExecutable: "/missing/python", aisbenchWorkPath: "/missing/aisbench", version: "1.0.0", workRoot: "/missing/jobs" } } }, workload: { type: "synthetic-text", inputTokens: 16, outputTokens: 4, requests: 4 }, concurrency: [2] },
};
await writeFile(experiment, JSON.stringify(config));

async function checkAbsence() {
  assert.match(await cli(["benchmark", "list"]), /\baisbench\b/iu);
  const loaded = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
  assert.equal(loaded.experiment.benchmark.name, "aisbench-native");
}

async function checkConfig() {
  const listed = await cli(["benchmark", "list"]);
  assert.match(listed, /aisbench/iu);
  assert.match(await cli(["benchmark", "info", "aisbench"]), /aisbench/iu);
  // Dry-run resolves credentials and validates configuration without network probes.
  process.env.AISBENCH_OFFLINE_KEY = "fixture-secret";
  await cli(["run", experiment, "--dry-run"]);
  const loaded = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
  assert.equal(loaded.experiment.components.driver.name, "aisbench-ssh");
  assert.equal(loaded.experiment.reporter.name, "aisbench-native-markdown");
  assert.deepEqual(loaded.experiment.metrics.map(item => item.name), ["aisbench-native-performance", "duration", "usage"]);
  const components = await bootstrap(loaded, directory);
  try {
    assert.equal(typeof components.benchmark.resolveSource, "function");
    assert.equal(typeof components.domain.get("driver").value.runWorkload, "function");
    assert.equal(typeof components.reporter.render, "function");
    assert.equal(components.metrics.length, 3);
    assert.deepEqual(components.pluginRuntime.reportingProviders, {
      "metrics:aisbench-native-performance": "aisbench-plugin", "reporter:aisbench-native-markdown": "aisbench-plugin",
    });
  } finally { await components.dispose(); }
  await writeFile(experiment, JSON.stringify({ ...config, scheduler: { name: "local", concurrency: 2 } }));
  assert.match(await cli(["run", experiment, "--dry-run"], false), /evaluation\.concurrency/iu);
  await writeFile(experiment, JSON.stringify({ ...config, benchmark: { name: "aisbench" }, evaluation: { ...config.evaluation, workload: { type: "dataset", dataset: "textvqa_gen_base64", requests: 100 }, concurrency: [1, 8] } }));
  assert.match(await cli(["run", experiment, "--dry-run"]), /aisbench-native-/u);
  const native = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
  assert.equal(native.experiment.benchmark.name, "aisbench-native");
  assert.equal(native.experiment.components.driver.name, "aisbench-ssh");
  assert.equal(native.experiment.reporter.name, "aisbench-native-markdown");
  assert.equal(native.experiment.benchmark.config.workload, undefined);
  await writeFile(experiment, JSON.stringify({ ...config, benchmark: { name: "aisbench" }, evaluation: { ...config.evaluation, workload: { type: "dataset", dataset: "gsm8k_gen", inputTokens: 1024, outputTokens: 1024, requests: 208 }, concurrency: [1, 8] } }));
  const fixed = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
  const componentsWithFixedInput = await bootstrap(fixed, directory);
  try {
    const benchmark = componentsWithFixedInput.benchmark;
    const signal = new AbortController().signal;
    const source = await benchmark.resolveSource(null, signal);
    const batches = [];
    for await (const ref of benchmark.enumerate(source, signal)) {
      const task = await benchmark.prepare(ref, source, signal);
      const measured = task.workload.payload.native;
      assert.equal(measured.syntheticWorkload.dataset, "gsm8k");
      assert.equal(measured.syntheticWorkload.inputLength, 1024);
      assert.equal(measured.syntheticWorkload.outputLength, 1024);
      assert.deepEqual(measured.dataCount, [208]);
      batches.push(...measured.concurrency);
    }
    assert.deepEqual(batches, [1, 8]);
  } finally { await componentsWithFixedInput.dispose(); }
  const generated = { ...config, benchmark: { name: "aisbench" }, evaluation: { target: structuredClone(config.evaluation.target), concurrency: [1, 8], workload: { type: "synthetic-multimodal", images: "multi_720p_5", textTokens: 32, requests: 16 } } };
  generated.evaluation.target.load.data = { mmmuParquetDir: "/data/MMMU" };
  await writeFile(experiment, JSON.stringify(generated));
  assert.match(await cli(["run", experiment, "--dry-run"]), /aisbench-native-/u);
  delete generated.evaluation.target.load.tokenizer;
  await writeFile(experiment, JSON.stringify(generated));
  assert.match(await cli(["run", experiment, "--dry-run"], false), /target\.load\.tokenizer/u);
  delete process.env.AISBENCH_OFFLINE_KEY;
}

async function checkReport() {
  // Persist only public contracts through the store returned by public bootstrap().
  const loaded = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
  const components = await bootstrap(loaded, directory);
  // Use the current driver's public contract and the full execution/store path without SSH.
  const measured = { model: "fixture", dataset: "synthetic", concurrency: 2, status: "measured", file: null,
    totals: { qps: "2.5", "P99 TTFT": "8.1" }, statistics: [] };
  const driver = {
    requirements: () => [],
    async runWorkload(workload, _session, { key, paths }) {
      await mkdir(join(paths.root, "performance", "outputs"), { recursive: true });
      await writeFile(join(paths.root, "performance", "outputs", "collection.json"), JSON.stringify(measured));
      return { summary: "completed fixture", usage: { inputTokens: null, outputTokens: null, totalTokens: null },
        observations: { kind: "aisbench-native", schemaVersion: 1, unitId: key.unitId,
          taskDigest: fingerprintConfig(workload.payload), phase: "performance", bundleDigest: workload.payload.bundleDigest,
          groups: [measured], collections: [] } };
    },
  };
  components.domain = new Map([["driver", { contract: driverContract.id, value: driver }]]);
  components.executor = driver;
  let runDirectory;
  try {
    const snapshot = await runEngine({ components, config: loaded, signal: new AbortController().signal });
    assert.equal(snapshot.run.status, "completed");
    assert.deepEqual(snapshot.records[0].assessment, { status: "valid" });
    assert.equal(snapshot.records[0].collection.artifacts, "complete");
    runDirectory = join(loaded.experiment.output.directory, snapshot.run.runId);
  } finally {
    await components.store.close();
    await components.dispose();
  }
  delete process.env.AISBENCH_OFFLINE_KEY;
  await rebuildReport(runDirectory);
  await cli(["report", runDirectory]);
  const markdown = await readFile(join(runDirectory, "report.md"), "utf8");
  for (const value of ["AISBench", "2.5", "P99 TTFT", "8.1", "completed"]) assert(markdown.includes(value), `Report is missing ${value}`);
  assert(!markdown.includes("fixture-secret"));
  const metrics = JSON.parse(await readFile(join(runDirectory, "metrics", "service", "requests.json"), "utf8"));
  assert.equal(metrics.data.points[0].performance.values.groups[0].totals.qps, "2.5");
  // The host must refuse to load a provider different from the one that produced the run.
  const manifestFile = join(runDirectory, "manifest.json");
  const saved = JSON.parse(await readFile(manifestFile, "utf8"));
  saved.pluginRuntime.entries.find(entry => entry.id === "aisbench-plugin").bundledVersion = "different-version";
  await writeFile(manifestFile, JSON.stringify(saved));
  await assert.rejects(rebuildReport(runDirectory), /Plugin version differs/iu);
}

if (scenario === "absence" || scenario === "all") await checkAbsence();
if (scenario === "config" || scenario === "all") await checkConfig();
if (scenario === "report" || scenario === "all") {
  await writeFile(experiment, JSON.stringify(config));
  await checkReport();
}
assert(["absence", "config", "report", "all"].includes(scenario), "Unknown test scenario");
try {
  assert.equal(await readFile(process.env.AISBENCH_TEST_EXTERNAL_LOG, "utf8"), "", "External operation was attempted");
} catch (error) { if (error.code !== "ENOENT") throw error; }
console.log(JSON.stringify({ passed: true, scenario }));
