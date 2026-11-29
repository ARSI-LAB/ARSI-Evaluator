import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";
import { initializeWorkflow, runWorkflow } from "../../src/application/workflow.js";
import { Evaluator } from "../../src/application/evaluator.js";
import { readBenchmarkResult } from "../fixtures/workflow/benchmark-plan.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { profileExport, lexicon } from "../fixtures/agentx/export.js";

vi.mock("../../src/runtimes/agentx/runtime.js", async original => ({
  ...await original<typeof import("../../src/runtimes/agentx/runtime.js")>(),
  agentXLocalInstallation: async () => undefined,
  resolveAgentXPython: async () => ({ executable: "python", version: "3.12.14" }),
  lockAgentXLexicon: async (name: string) => ({ ...lexicon, path: name }),
}));

test("editable AgentX replay collects each profiling phase and preserves unforeseen tool fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "measure-agentx-"));
  const prepare = LocalEnvironment.prototype.prepare;
  const exportData = { ...profileExport(), future_counter: { avg: 17 } };
  vi.spyOn(LocalEnvironment.prototype, "prepare").mockImplementation(async function (this: LocalEnvironment, ...args) {
    const session = await prepare.apply(this, args);
    const start = session.start.bind(session);
    Object.assign(session, { runtime: { root, identity: "fixture", persistent: false } });
    session.start = (spec, signal) => {
        const program = `
          const fs = require("node:fs/promises"), {join} = require("node:path");
          (async () => { let input = ""; for await (const chunk of process.stdin) input += chunk;
            const request = JSON.parse(input), window = request.measurementWindow;
            await fs.mkdir(request.artifactDir);
            if (window) {
              await fs.writeFile(join(window, "start"), "");
            while (!(await fs.stat(join(window, "ready")).catch(() => null))) await new Promise(r => setTimeout(r, 10));
              await fs.writeFile(join(window, "end"), "");
            }
            console.log(JSON.stringify({schemaVersion:1,type:"result",export:${JSON.stringify(exportData)}}));
          })().catch(error => { console.error(error); process.exitCode = 1; });`;
        return start({ ...spec, executable: process.execPath, args: ["-e", program] }, signal);
    };
    return session;
  });
  try {
    const configPath = join(root, "measure.yaml"), patchPath = join(root, "patch.yaml");
    await writeFile(patchPath, stringify([{ insert: [{ id: "test-collector", name: resolve("tests/fixtures/workflow/measurement-plugin.mjs") }] }]));
    await mkdir(join(root, "data"));
    await writeFile(join(root, "data/traces.jsonl"), '{"trace":1}\n');
    await writeFile(join(root, "tokenizer.json"), "{}");
    await initializeWorkflow("agentx.loadtest", configPath);
    const document = parse(await readFile(configPath, "utf8"));
    const group = document.workflow.steps[0], replay = group.steps[0];
    group.forEach.items.value = [1, 4].map(concurrency => ({ id: "c" + concurrency, concurrency }));
    replay.config.workload.localPath = "./data";
    replay.config.runner = { tokenizer: join(root, "tokenizer.json") };
    document.resources.sampler = { use: "fixture.sampler", scope: "attempt" };
    replay.collectors = ["sampler"];
    await writeFile(configPath, stringify(document));
    const run = await runWorkflow({ configPath, patchPath, env: { MODEL_API_KEY: "fixture-key" } });
    expect(run.record.status, JSON.stringify(run.record.steps.filter(row => row.errors.length))).toBe("completed");
    const files = run.record.artifacts.filter(file => file.protocol === "arsi.collection-jsonl/v1");
    expect(files).toHaveLength(2);
    const points = await Promise.all(files.map(async file => JSON.parse(await readFile(join(run.directory, file.path), "utf8"))));
    expect(points.map(point => point.conditions.workload.concurrency)).toEqual([1, 4]);
    expect(points.every(point => point.values.future_counter.avg === 17 && point.collectors.sampler.counter === 33 && point.summary.profiling)).toBe(true);
    expect(run.record.artifacts.filter(file => file.protocol === "fixture.stopped/v1")).toHaveLength(2);
    const legacy = join(root, "benchmark.yaml");
    await writeFile(legacy, stringify({ workflow: "benchmark.evaluate", with: {
      services: { default: { model: "your-model", base_url: "http://127.0.0.1:8000/v1", apiKeyEnv: "MODEL_API_KEY" } },
      environment: "local", benchmark: { name: "agentx", scenario: "standard", config: { ...replay.config.workload, concurrency: [1, 4] },
        solver: { config: replay.config.runner } } }, output: { directory: "legacy" } }));
    const baseline = await readBenchmarkResult(await new Evaluator().run({ configPath: legacy, env: { MODEL_API_KEY: "fixture-key" } }));
    expect(baseline.snapshot.records).toHaveLength(2);
    for (const record of baseline.snapshot.records) {
      expect(record.executionStatus, JSON.stringify(record.errors)).toBe("completed");
      const point = points.find(item => item.conditions.id === record.key.taskId);
      expect(point).toBeDefined();
      expect(record.solve?.observations).toMatchObject({ profiling: point.summary.profiling });
    }
  } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
}, 60000);
