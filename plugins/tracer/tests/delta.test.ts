import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { loadConfig } from "../../../src/application/config.js";
import { runEngine } from "../../../src/application/run-engine.js";
import { harness } from "../../../tests/fixtures/engine/fakes.js";
import { population, prepareFeedback } from "../collector/aggregate.js";
import { compareTasks } from "../collector/task-comparison.js";
import { buildConclusion } from "../collector/conclusion.js";
import { computeDelta } from "../collector/delta.js";
import { TraceStore } from "../collector/trace-store.js";

const pop = population([], [{ task_id: "one", success: true }]);

const run = {
  maxUnits: null as number | null,
  unitIds: null as string[] | null,
  timeoutSeconds: 7200,
  onError: "continue",
};

const config = {
  model: "fixture",
  api: "openai-completions",
  provider: null,
  hardware: "npu",
  benchmark: "cli-fixture",
  environment: "local",
  protocol: "harness",
  executor: "cli-fixture",
  scheduler: "local",
  metrics: ["success-rate", "duration", "usage"],
  reporter: "markdown",
  run,
};

function attributionOf(current: Record<string, unknown>, parent: Record<string, unknown>, sameFingerprint = false): unknown {
  const [delta] = computeDelta({ config: current, fingerprint: sameFingerprint ? "a" : "b" }, pop,
    { config: parent, fingerprint: "a" }, pop, "parent", "en");
  return delta.attribution;
}

test("identical nested run config is not reported as a benchmark change", () => {
  const current = { ...config, run: { ...run } };
  const parent = { ...config, run: { ...run } };
  expect(attributionOf(current, parent, true)).toMatchObject({ changed: "none", keys: [] });
});

test("a model-only change is attributed to the model despite the nested run config", () => {
  expect(attributionOf({ ...config, model: "other" }, config)).toMatchObject({
    changed: "model",
    keys: ["model"],
  });
});

test("a real task scope change is still reported as a benchmark change", () => {
  expect(attributionOf({ ...config, run: { ...run, unitIds: ["a"] } }, config)).toMatchObject({
    changed: "benchmark",
    keys: ["run"],
  });
});

test("MMLU-Pro runs report the selected Harness through the stored run summary", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-executor-"));
  const db = new TraceStore(":memory:");
  try {
    for (const executor of ["minimaxcode", "opencode"]) {
      const loaded = await loadConfig(resolve(`playbook/mmlu-pro/mmlu-pro-${executor}.yaml`), {}, {
        MODEL_NAME: "fixture-model", MODEL_ENDPOINT: "https://fixture.invalid/v1", MODEL_API_KEY: "test-only-key",
      });
      loaded.experiment.output.directory = join(root, "results");
      const fixture = harness(join(root, executor));
      try {
        const { run } = await runEngine({
          components: fixture.components, config: loaded, runId: executor, signal: new AbortController().signal,
        });
        const summary = run.configSummary;
        if (!summary || typeof summary !== "object" || Array.isArray(summary)) throw new Error("missing run summary");
        expect(summary).toMatchObject({ protocol: "harness", executor, evaluation: {
          solveTimeoutSeconds: expect.toBeOneOf([null, expect.any(Number)]),
          verifyTimeoutSeconds: expect.toBeOneOf([null, expect.any(Number)]),
          scoreAfterSolveTimeout: expect.toBeOneOf([null, true, false]),
        } });
        db.upsertRun(executor, executor, executor === "opencode" ? "minimaxcode" : null, run.configFingerprint, summary);
      } finally {
        await fixture.dispose();
      }
    }
    const current = db.getRun("opencode");
    expect(current?.fingerprint).not.toBe(db.getRun("minimaxcode")?.fingerprint);
    const { feedback } = prepareFeedback("opencode", current, [], [], db, "zh");
    expect(feedback.delta_vs_parent).toMatchObject({
      attribution: { changed: "harness", keys: ["executor"], note: expect.stringMatching(/minimaxcode.*opencode/) },
    });
    expect(feedback.explain).not.toContain("噪声");
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("executor meaning follows the protocol and simultaneous changes are preserved", () => {
  const driver = { protocol: "infer-engine", executor: "agentx" };
  expect(attributionOf({ ...driver, executor: "aisbench" }, driver)).toMatchObject({
    changed: "driver", keys: ["executor"], note: expect.stringMatching(/agentx.*aisbench/),
  });
  const operator = { protocol: "operator", benchmark: "kernel" };
  expect(attributionOf(operator, operator, true)).toMatchObject({ changed: "none", keys: [] });
  expect(attributionOf({ protocol: "other", executor: "new" }, { protocol: "other" })).toMatchObject({
    changed: "executor", keys: ["executor"],
  });
  expect(attributionOf({ ...config, executor: "other", model: "new" }, config)).toMatchObject({
    changed: "mixed", keys: expect.arrayContaining(["executor", "model"]),
  });
});

test("a protocol switch prevents a verdict and significance claim even when task IDs match", () => {
  const rows = Array.from({ length: 20 }, (_, id) => ({ task_id: String(id), success: true }));
  const previous = rows.map(row => ({ ...row, success: false }));
  const sample = population([], rows);
  const run = { config: { ...config, protocol: "infer-engine", executor: "agentx" }, status: "finished" };
  const matches = compareTasks(rows, previous);
  const [delta] = computeDelta(run, sample, { config }, population([], previous), "parent", "en", matches);
  expect(delta.attribution).toMatchObject({ keys: expect.arrayContaining(["protocol"]) });
  expect(delta).toMatchObject({ significant: false, significant_metrics: [], success_rate_ci: null });
  const conclusion = buildConclusion("run", run, sample, [], rows, [], delta, matches);
  expect(conclusion.task_summary).toMatchObject({ comparable_pass_fail: 0 });
  expect(conclusion.verdict).toMatchObject({ decision: "inconclusive", reasons: [{ code: "protocol_changed" }] });
});

test("unexplained fingerprint changes and incomplete metadata cannot establish identical configurations", () => {
  expect(attributionOf(config, config)).toMatchObject({ changed: "hash", keys: [] });
  expect(attributionOf({ ...config, extraSetting: 1 }, config)).toMatchObject({ changed: "other", keys: ["extraSetting"] });
  expect(attributionOf({ ...config, reasoningEffort: "high" }, config)).toMatchObject({ changed: "model", keys: ["reasoningEffort"] });
  expect(attributionOf({ ...config, hardware: "cpu" }, config)).toMatchObject({ changed: "infra", keys: ["hardware"] });
  expect(computeDelta({ config }, pop, { config }, pop, "parent")[0].attribution).toMatchObject({ changed: "unknown" });
  expect(computeDelta(null, pop, null, pop, "parent")[0].attribution).toMatchObject({ changed: "unknown" });
});

test("a budget-only change explains the possible gain and identifies both time limits", () => {
  const settings = (solveTimeoutSeconds: number) => ({ ...config,
    evaluation: { solveTimeoutSeconds, verifyTimeoutSeconds: 20, scoreAfterSolveTimeout: false } });
  expect(attributionOf(settings(120), settings(60))).toMatchObject({
    keys: ["evaluation"], note: expect.stringMatching(/evaluation\.solveTimeoutSeconds 60 → 120.*budget/),
  });
});
