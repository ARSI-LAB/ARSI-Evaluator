import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectWorkflow, rebuildWorkflowReport, runWorkflow } from "arsi-evaluator";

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
  services: { default: { model: "fixture", base_url: "http://127.0.0.1:1/v1", apiKeyEnv: "AISBENCH_OFFLINE_KEY" } },
  benchmark: {
    name: "aisbench", config: { workload: { inputLength: 16, outputLength: 4, dataCount: 4, concurrency: 2 } },
    solver: { name: "aisbench-ssh", config: {
      remote: { ssh: { host: "fixture.invalid", user: "benchmark", identityFile: "missing-identity" },
        pythonExecutable: "/missing/python", aisbenchWorkPath: "/missing/aisbench", aisbenchVersion: "1.0.0", workRoot: "/missing/jobs" },
      tokenizerPath: "/missing/tokenizer",
    } },
  },
};
async function writeExperiment(parameters) {
  await writeFile(experiment, JSON.stringify({ workflow: "benchmark.evaluate", with: parameters,
    output: { directory: join(directory, "runs") } }));
}

async function resolvedExperiment() {
  const plan = await inspectWorkflow({ configPath: experiment, networkConfigPath });
  return plan.document.workflow.resources.benchmark.config.experiment.value;
}
await writeExperiment(config);

async function checkAbsence() {
  assert.match(await cli(["benchmark", "list"]), /\baisbench\b/iu);
  const loaded = await resolvedExperiment();
  assert.equal(loaded.benchmark.name, "aisbench");
}

async function checkConfig() {
  const listed = await cli(["benchmark", "list"]);
  assert.match(listed, /aisbench/iu);
  assert.match(await cli(["benchmark", "info", "aisbench"]), /aisbench/iu);
  // Dry-run resolves credentials and validates configuration without network probes.
  process.env.AISBENCH_OFFLINE_KEY = "fixture-secret";
  await cli(["run", experiment, "--dry-run"]);
  const loaded = await resolvedExperiment();
  assert.equal(loaded.solver.name, "aisbench-ssh");
  assert.equal(loaded.reporter.name, "aisbench-markdown");
  assert.deepEqual(loaded.metrics.map(item => item.name), ["aisbench-performance", "duration", "usage"]);
  await writeExperiment({ ...config, scheduler: { name: "local", concurrency: 2 } });
  assert.match(await cli(["run", experiment, "--dry-run"], false), /concurrency=1/iu);
  const { aisbenchWorkPath: _legacy, ...nativeRemote } = config.benchmark.solver.config.remote;
  await writeExperiment({ ...config, benchmark: { name: "aisbench", scenario: "native",
    config: { backend: "vllm_api_general_chat", datasets: ["textvqa_gen_base64"], concurrency: [1, 8], dataCount: 100 },
    solver: { config: { remote: nativeRemote, tokenizerPath: "/tokenizer" } } } });
  assert.match(await cli(["run", experiment, "--dry-run"]), /aisbench-native-/u);
  const native = await resolvedExperiment();
  assert.equal(native.benchmark.name, "aisbench-native");
  assert.equal(native.solver.name, "aisbench-ssh");
  assert.equal(native.reporter.name, "aisbench-native-markdown");
  assert.equal(native.benchmark.config.workload, undefined);
  const generated = { name: "aisbench", scenario: "native",
    config: { backend: "vllm_api_general_chat", concurrency: [1, 8], dataCount: 16,
      multimodalGeneration: { imageScenario: "multi_720p_5", textTokens: 32, mmmuParquetDir: "/data/MMMU" } },
    solver: { config: { remote: nativeRemote, tokenizerPath: "/tokenizer" } } };
  await writeExperiment({ ...config, benchmark: generated });
  assert.match(await cli(["run", experiment, "--dry-run"]), /aisbench-native-/u);
  delete generated.solver.config.tokenizerPath;
  await writeExperiment({ ...config, benchmark: generated });
  assert.match(await cli(["run", experiment, "--dry-run"], false), /tokenizerPath/u);
  delete process.env.AISBENCH_OFFLINE_KEY;
}

async function checkReport() {
  process.env.AISBENCH_OFFLINE_KEY = "fixture-secret";
  process.env.AISBENCH_TEST_SSH = "standard";
  const run = await runWorkflow({ configPath: experiment, networkConfigPath });
  assert.equal(run.record.status, "completed", JSON.stringify(run.record.steps));
  const runDirectory = run.directory;
  delete process.env.AISBENCH_TEST_SSH;
  delete process.env.AISBENCH_OFFLINE_KEY;
  await rebuildWorkflowReport(runDirectory);
  await cli(["report", runDirectory]);
  const markdown = await readFile(join(runDirectory, "report.md"), "utf8");
  for (const value of ["AISBench", "2.5", "P99 TTFT", "8.1", "completed"]) assert(markdown.includes(value), `Report is missing ${value}`);
  assert(!markdown.includes("fixture-secret"));
  const metrics = JSON.parse(await readFile(join(runDirectory, "benchmark-evidence", run.record.runId, "metrics.json"), "utf8"));
  assert.equal(metrics.metrics["aisbench-performance"].points[0].measurement.rows[0].qps, "2.5");
  // The host must refuse to load a provider different from the one that produced the run.
  const manifestFile = join(runDirectory, "workflow-reporting.json");
  const saved = JSON.parse(await readFile(manifestFile, "utf8"));
  saved.entries.find(entry => entry.id === "aisbench-plugin").bundledVersion = "different-version";
  await writeFile(manifestFile, JSON.stringify(saved));
  await assert.rejects(rebuildWorkflowReport(runDirectory), /Plugin version differs/iu);
}

if (scenario === "absence" || scenario === "all") await checkAbsence();
if (scenario === "config" || scenario === "all") await checkConfig();
if (scenario === "report" || scenario === "all") {
  await writeExperiment(config);
  await checkReport();
}
assert(["absence", "config", "report", "all"].includes(scenario), "Unknown test scenario");
try {
  assert.equal(await readFile(process.env.AISBENCH_TEST_EXTERNAL_LOG, "utf8"), "", "External operation was attempted");
} catch (error) { if (error.code !== "ENOENT") throw error; }
console.log(JSON.stringify({ passed: true, scenario }));
