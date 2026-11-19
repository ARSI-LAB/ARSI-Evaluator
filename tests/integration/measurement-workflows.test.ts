import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import { stringify } from "yaml";
import { inspectWorkflow, runWorkflow } from "../../src/application/workflow.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture(steps: object[], sampler: object = {}) {
  const root = await mkdtemp(join(tmpdir(), "measurement-wf-")); roots.push(root);
  const patchPath = join(root, "patch.yaml"), configPath = join(root, "test.yaml");
  await writeFile(patchPath, stringify([{ insert: [{ id: "measurement-test", name: resolve("tests/fixtures/workflow/measurement-plugin.mjs") }] }]));
  await writeFile(configPath, stringify({ resources: { sampler: { use: "fixture.sampler", scope: "step", config: sampler } },
    workflow: { steps }, output: { directory: "./runs" } }));
  return { configPath, patchPath, env: {} };
}
const load = { id: "load", use: "fixture.pressure" };
const summary = { id: "summary", use: "measurement.summary", config: { fields: ["/throughput"] } };
test("an external measurement and collector compose, and a new field can be selected offline", async () => {
  const options = await fixture([{ ...load, collectors: ["sampler"] }, summary]);
  const plan = await inspectWorkflow(options);
  expect(plan.document.workflow.steps[1]).toMatchObject({ inputs: { measurements: { ref: "load.outputs.measurements" } } });
  const first = await runWorkflow(options);
  expect(first.record.status, JSON.stringify(first.record.errors)).toBe("completed");
  expect(first.record.artifacts.some(asset => asset.protocol === "fixture.stopped/v1")).toBe(true);
  const raw = first.record.artifacts.find(asset => asset.protocol === "arsi.collection-jsonl/v1")!;
  const file = join(first.directory, raw.path);
  expect(JSON.parse(await readFile(file, "utf8")).values["future/counter"]).toBe(19);
  const offline = await fixture([{ id: "saved", use: "measurement.read", config: { file } },
    { ...summary, config: { fields: ["/future~1counter"] } }]);
  const result = await runWorkflow(offline);
  expect(result.record.steps.at(-1)?.outputs.rows).toEqual([{ conditions: { device: 3 }, values: { "/future~1counter": 19 } }]);
  expect(result.record.resources).toHaveLength(0);
  const alternative = await runWorkflow(await fixture([load, { id: "custom", use: "fixture.analyze" }]));
  expect(alternative.record.steps.at(-1)?.outputs.count).toBe(1);
  expect(alternative.record.resources).toHaveLength(0);
}, 60000);

test.each([[summary], [{ id: "ambiguous", use: "fixture.twoOutputs" }, summary]])("inspect rejects missing or ambiguous measurement input", async (...steps) => {
  await expect(inspectWorkflow(await fixture(steps))).rejects.toThrow("workflow.summary.inputs.measurements");
}, 20000);

test("failed and cancelled measurements stop their sampler", async () => {
  const failed = await runWorkflow(await fixture([{ ...load, collectors: ["sampler"] }], { fail: true }));
  expect(failed.record.status).toBe("failed");
  expect(failed.record.artifacts.some(asset => asset.protocol === "fixture.stopped/v1")).toBe(true);
  const controller = new AbortController();
  const options = await fixture([{ ...load, collectors: ["sampler"], config: { wait: true } }]);
  const cancelled = await runWorkflow({ ...options, signal: controller.signal,
    onEvent(event) { if (event.message === "load entered") controller.abort(); } });
  expect(cancelled.record.status).toBe("cancelled");
  expect(cancelled.record.artifacts.some(asset => asset.protocol === "fixture.stopped/v1")).toBe(true);
}, 30000);


test("a bound collector requires both a window and a reading", async () => {
  for (const [config, sampler, expected] of [
    [{ skipWindow: true }, {}, "did not complete its configured measurement window"],
    [{}, { empty: true }, "no observations"],
  ] as const) {
    const result = await runWorkflow(await fixture([{ ...load, config, collectors: ["sampler"] }], sampler));
    expect(result.record.status).toBe("failed");
    expect(result.record.steps.flatMap(step => step.errors).some(error => error.message.includes(expected))).toBe(true);
  }
}, 30000);
