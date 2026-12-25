import { consumeJiuwenswarm } from "../../src/runtimes/jiuwenswarm/protocol.js";
import { reporting as contribution } from "../../src/domains/harness/reporting.js";
import { testUnits } from "../fixtures/results/units.js";
import { harnessResult } from "../../src/domains/harness/result.js";
import { attemptTimeoutKind } from "../../src/core/results/evaluation-outcome.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { runEngine } from "../../src/application/run-engine.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { resultDirectory } from "../../src/core/artifacts/artifacts.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { planResume } from "../../src/core/recovery/resume.js";
import { LocalScheduler } from "../../src/plugins/schedulers/local/scheduler.js";
import { computeSuccessRate } from "../../src/plugins/metrics/success-rate.js";
import { HarborScoreMetrics } from "../../src/domains/harness/metrics/harbor-score.js";
const harborScore = new HarborScoreMetrics({ dimensions: [] });
import { renderMarkdown as renderBase } from "../../src/plugins/reporters/markdown.js";
function renderMarkdown(snapshot: Parameters<typeof renderBase>[0], metrics: Parameters<typeof renderBase>[1], evidenceRoot = "") {
  return renderBase(snapshot, metrics, evidenceRoot, contribution.sections({ snapshot, metrics, evidenceRoot }), contribution.labels);
}
import { harness, source } from "../fixtures/engine/fakes.js";
import { storeRun, fixtureTrajectory } from "../fixtures/results/store-fixture.js";

const fixtures: { root: string; value: ReturnType<typeof harness> }[] = [];
afterEach(async () => {
  for (const { root, value } of fixtures.splice(0)) {
    await value.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
async function fixture(options: Parameters<typeof harness>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), "timeout-outcomes-"));
  const value = harness(root, options);
  fixtures.push({ root, value });
  value.components.scheduler = new LocalScheduler(1);
  return value;
}
async function untilAborted(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason;
  await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

test.each([
  { phase: "solve", taskLimit: 0.01, override: 0.3, status: "completed" },
  { phase: "solve", taskLimit: 0.3, override: 0.01, status: "completed" },
  { phase: "verify", taskLimit: 0.01, override: 0.3, status: "completed" },
  { phase: "verify", taskLimit: 0.3, override: 0.01, status: "failed" },
] as const)("explicit $phase ceiling $override replaces task ceiling $taskLimit", async ({ phase, taskLimit, override, status }) => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 2;
  value.config.experiment.protocolOptions = { [phase === "solve" ? "solveTimeoutSeconds" : "verifyTimeoutSeconds"]: override };
  const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
  value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args), phaseTimeoutSeconds: { [phase]: taskLimit } });
  if (phase === "solve") {
    const solve = value.components.solver.solve.bind(value.components.solver);
    value.components.solver.solve = async (...args) => { await delay(70, undefined, { signal: args[2].signal }); return solve(...args); };
  } else {
    const verify = value.components.benchmark.verify.bind(value.components.benchmark);
    value.components.benchmark.verify = async (...args) => { await delay(70, undefined, { signal: args[3] }); return verify(...args); };
  }
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(result.records[0]?.executionStatus).toBe(status);
  if (phase === "solve" && override < taskLimit)
    expect(result.records[0]).toMatchObject({ assessment: { status: "valid" }, result: { payload: { verdict: { score: 1 } } }, errors: expect.arrayContaining([expect.objectContaining({ code: "SOLVER_AGENT_TIMEOUT" })]) });
  if (status === "failed") expect(result.records[0]).toMatchObject({ assessment: { status: "unavailable" }, result: { payload: { verdict: null } },  });
});

test("a long phase override cannot extend a shorter whole-task deadline", async () => {
  const value = await fixture({ wait: true });
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 0.05;
  value.config.experiment.protocolOptions = { solveTimeoutSeconds: 100 };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(result.records[0]).toMatchObject({ executionStatus: "timed-out", result: { payload: { verdict: null } } });
  expect(value.events).not.toContain("verify");
  expect(result.records[0]!.durationMs).toBeLessThan(2000);
});

test("runTask without an explicit whole-task budget can solve past the old 300-second default", async () => {
  const value = await fixture();
  await value.components.store.create(value.config.experiment.output.directory, { ...storeRun, source, units: testUnits(["a"]) }, {});
  const solve = value.components.solver.solve.bind(value.components.solver);
  value.components.solver.solve = async (...args) => { const result = await solve(...args); vi.advanceTimersByTime(301_000); return result; };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const record = await runTask(onDemand({ runId: storeRun.runId, unitId: "a", attemptId: "default-budget", ref: { id: "a", recordKey: "a" }, configFingerprint: storeRun.configFingerprint }),
      value.components, source, new AbortController().signal);
    expect(record.executionStatus).toBe("completed");
  } finally { vi.useRealTimers(); }
});

test.each([true, false])("JiuwenSwarm deadline keeps known usage with grading=%s", async grade => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 3600;
  value.config.experiment.protocolOptions = { scoreAfterSolveTimeout: grade, ...(grade && { solveTimeoutSeconds: 1800 }) };
  const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
  value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args), phaseTimeoutSeconds: { solve: 28_800 } });
  const counts = { inputTokens: 600, outputTokens: 60, totalTokens: 660, cacheReadTokens: 500, reasoningTokens: 42 };
  const usage = { ...counts, modelUsage: { main: counts } };
  let remaining = 0;
  value.components.solver.solve = async (_input, _session, context) => {
    remaining = context.remainingMs?.() ?? 0;
    const result = { schema_version: "0.1", sequence: 0, type: "result", request_id: "r", session_id: "s",
      status: "timed_out", exit_code: 124, error: { code: "TIMEOUT", message: "Timed out" },
      usage: { input_tokens: 600, output_tokens: 60, total_tokens: 660 } };
    await writeFile(join(context.paths.execution, "model-usage.json"), JSON.stringify({ requests: 3, reported: 2, usage: counts }));
    return consumeJiuwenswarm({
      stdout: (async function* () { yield Buffer.from(JSON.stringify(result) + "\n"); })(),
      stderr: (async function* () { yield Buffer.from("EVALUATOR_MODEL_USAGE " +
        JSON.stringify({ requests: 3, reported: 2, usage }) + "\n"); })(),
      done: Promise.resolve({ code: 124, signal: null }), async stop() {},
    }, context, "");
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  const limit = (grade ? 1800 : 3600) * 1000;
  expect(remaining).toBeGreaterThan(limit - 10_000);
  expect(remaining).toBeLessThanOrEqual(limit);
  expect(result.records[0]).toMatchObject({
    executionStatus: grade ? "completed" : "timed-out", assessment: { status: "valid", passed: grade },
    result: { payload: { solve: { finalText: "", usage, observations: { incomplete: true } } } },
    accounting: { complete: false, modelUsage: usage.modelUsage, observations: expect.arrayContaining([
      expect.objectContaining({ id: "totalTokens", value: 660 }),
    ]) },
  });
  const report = renderMarkdown(result, {});
  expect(report).toContain("因超时终止 " + (grade ? "0" : "1"));
  expect(report).toContain("Agent 解题超时 1，其中超时后完成评分 " + (grade ? "1" : "0"));
  expect(report).toContain("| 答对 / 答错 | " + (grade ? "1" : "0") + " / 0 |");
});

test("a run can force a valid zero after solve timeout and skip the task on resume", async () => {
  const value = await fixture();
  value.config.experiment.protocolOptions = { scoreAfterSolveTimeout: false };
  const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
  value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args), phaseTimeoutSeconds: { solve: 0.03 } });
  const solve = value.components.solver.solve.bind(value.components.solver);
  const calls: string[] = [];
  value.components.solver.solve = async (...args) => {
    calls.push(args[0].id);
    if (args[0].id === "a") await untilAborted(args[2].signal);
    return solve(...args);
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(calls).toEqual(["a", "b", "c"]);
  expect(value.events.filter(event => event === "verify")).toHaveLength(2);
  expect(result.run.status).toBe("completed");
  expect(result.records[0]).toMatchObject({ executionStatus: "timed-out", result: { payload: { solve: null, verdict: null } },  });
  expect(computeSuccessRate(result)).toMatchObject({ selected: 3, denominator: 3, invalid: 0, passed: 2, rate: 2 / 3 });
  expect((await harborScore.calculate(result)).meanReward).toBe(2 / 3);
  expect(renderMarkdown(result, {})).toContain("| a | timeout (agent) | 0 |");
  expect(renderMarkdown(result, {})).not.toContain("**未完成");
  const attempts = await value.components.store.listAttempts();
  expect(planResume(result.run, attempts, result.run.configFingerprint).restartUnitIds).toEqual([]);
  await value.components.store.close();
  const resumed = await runEngine({ ...value, signal: new AbortController().signal,
    resumeDirectory: join(value.config.experiment.output.directory, result.run.runId) });
  expect(resumed.run.status).toBe("completed");
  expect(calls).toHaveLength(3);
});

test("a task-wide deadline during solving preserves the disclosed task and scores zero", async () => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 0.25;
  value.config.experiment.protocolOptions = { includeTaskAnswer: true };
  value.components.benchmark.discloseAnswer = () => "reference";
  value.components.solver.solve = async (_input, _session, context) => {
    await untilAborted(context.signal); throw new Error("unreachable");
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(result.run.status).toBe("completed");
  expect(result.records[0]).toMatchObject({ executionStatus: "timed-out",
    assessment: { status: "valid", passed: false, score: 0 },
    result: { payload: { solve: null, verdict: null, task: { prompt: "Public question", answer: "reference" } } } });
  const attempts = await value.components.store.listAttempts();
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.record).toEqual(result.records[0]);
  expect(planResume(result.run, attempts, result.run.configFingerprint).restartUnitIds).toEqual([]);
});

test.each([true, false])("a unit deadline in step two keeps step evidence and attachments (includeTaskAnswer=%s)", async includeTaskAnswer => {
  const { components, config } = await fixture();
  const { benchmark, environment, solver, store } = components;
  const image = { kind: "image", mediaType: "image/png", path: "input.png", sha256: "a".repeat(64) } as const;
  const locked = { ...source, files: [{ path: image.path, sha256: image.sha256, origin: "fixture" }] };
  const prepare = benchmark.prepare.bind(benchmark);
  benchmark.prepare = async (...args) => {
    const base = await prepare(...args);
    return { ...base, steps: ["first", "second", "third"].map(name => ({
      name, task: { ...base, input: { id: base.id, prompt: name, ...(name === "second" && { attachments: [image] }) } },
    })) };
  };
  benchmark.discloseAnswer = task => task.input.prompt + " answer";
  benchmark.verify = async () => ({ score: 0.8, passed: false, details: {} });
  benchmark.evaluateSteps = (_, steps) => ({ verdict: steps.at(-1)?.verdict ?? null, continue: true });
  const open = environment.prepare.bind(environment);
  environment.prepare = async (...args) => ({ ...await open(...args), async resumePublicAccess() {} });
  solver.inputModalities = ["text", "image"];
  const solve = solver.solve.bind(solver);
  const visited: string[] = [];
  solver.solve = async (input, session, context) => {
    visited.push(input.prompt);
    if (input.prompt === "second") {
      vi.advanceTimersByTime(10_001);
      context.signal.throwIfAborted();
    }
    return solve(input, session, context);
  };
  const run = { ...storeRun, source: locked, units: testUnits(["a"]) };
  await store.create(config.experiment.output.directory, run, {});
  const job = { runId: run.runId, unitId: "a", attemptId: "interrupted", ref: { id: "a", recordKey: "a" }, configFingerprint: run.configFingerprint };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const record = await runTask(onDemand(job), components, locked, new AbortController().signal,
      { timeoutSeconds: 10, protocolOptions: { includeTaskAnswer } });
    expect(visited).toEqual(["first", "second"]);
    expect(record).toMatchObject({ executionStatus: "timed-out", cleanupStatus: "cleaned",
      assessment: { status: "valid", passed: false, score: 0 }, accounting: { complete: false, observations: expect.arrayContaining([expect.objectContaining({ id: "totalTokens", value: 5 })]) } });
    const timeouts = record.errors.filter(error => error.code === "SOLVER_AGENT_TIMEOUT");
    expect(timeouts).toMatchObject([{ phase: "execute", stage: "solve" }]);
    const payload = harnessResult(record);
    expect(payload).toMatchObject({ solve: null, verdict: null, inputAttachments: [image], steps: [
      { name: "first", solve: { finalText: "Answer: 42" }, verdict: { score: 0.8 }, errors: [] },
      { name: "second", solve: null, verdict: null, errors: timeouts },
    ] });
    expect(payload?.task).toEqual(includeTaskAnswer ? { prompt: "second", answer: "second answer" } : undefined);
    const output = join(config.experiment.output.directory, run.runId, resultDirectory(run, record.key));
    expect(JSON.parse(await readFile(join(output, "result.json"), "utf8"))).toEqual(record);
    for (const step of payload?.steps ?? [])
      expect(JSON.parse(await readFile(join(output, step.evidencePath, "result.json"), "utf8"))).toEqual(step);
  } finally { vi.useRealTimers(); }
});

test.each(["partial", "missing-session", "missing-trajectory", "export-failure"] as const)(
  "Agent timeout with %s evidence keeps independent collection failures separate",
  async evidence => {
    const value = await fixture(evidence === "export-failure" ? { transfer: true, fail: "export" } : {});
    value.config.experiment.run.unitIds = ["a"];
    const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
    value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args), phaseTimeoutSeconds: { solve: 0.15 } });
    value.components.solver.solve = async (_input, _session, context) => {
      await writeFile(join(context.paths.execution, "model-usage.json"), JSON.stringify({
        requests: 3, reported: 2, usage: { inputTokens: 600, outputTokens: 60 },
      }));
      if (evidence !== "missing-trajectory")
        await writeFile(join(context.paths.execution, "trajectory.json"), fixtureTrajectory([1], context.key));
      if (evidence !== "missing-session")
        await writeFile(join(context.paths.execution, "session.jsonl"), '{"fixture":true}\n');
      await untilAborted(context.signal);
      throw new Error("unreachable");
    };
    const result = await runEngine({ ...value, signal: new AbortController().signal });
    const record = result.records[0]!;
    expect(record.accounting).toMatchObject({ complete: false, observations: expect.arrayContaining([
      expect.objectContaining({ id: "totalTokens", value: 660, complete: false }),
    ]) });
    expect(harnessResult(record)?.solve).toMatchObject({ observations: { incomplete: true },
      usage: { inputTokens: 600, outputTokens: 60, totalTokens: 660 } });
    if (evidence === "export-failure") {
      expect(record).toMatchObject({ executionStatus: "failed", assessment: { status: "unavailable" }, result: { payload: { verdict: null } }, cleanupStatus: "cleaned" });
      expect(value.events).not.toContain("verify");
    } else {
      expect(record).toMatchObject({ executionStatus: "completed", assessment: { status: "valid" }, result: { payload: { verdict: { score: 1 } } }, cleanupStatus: "cleaned" });
      expect(computeSuccessRate(result)).toMatchObject({ denominator: 1, passed: 1, invalid: 0, rate: 1 });
    }
    if (evidence === "partial") {
      expect(record.errors.map(error => error.code)).toEqual(["SOLVER_AGENT_TIMEOUT"]);
      expect(record.warnings).toEqual([expect.objectContaining({ phase: "collect", code: "ARTIFACT_COLLECTION_INCOMPLETE" })]);
      expect((record.collection.groups["execution-trace"]?.status ?? "not-produced")).toBe("partial");
      const report = renderMarkdown(result, {});
      expect(report).toContain("异常任务 1；错误记录 1（主流程 1；证据收集 0；资源清理 0）");
      expect(report).toContain("警告涉及 1 个任务，共 1 条记录");
      expect(report.split("## 错误分类与处理")[1]?.split("## 警告")[0]).not.toContain("ARTIFACT_COLLECTION_INCOMPLETE");
    } else {
      expect(record.errors).toContainEqual(expect.objectContaining({ phase: "collect", code: "ARTIFACT_COLLECTION_INCOMPLETE" }));
      expect(record.warnings ?? []).toEqual([]);
    }
    expect((await value.components.store.listAttempts())[0]?.record).toEqual(record);
  },
);

test("environment deadline is invalid immediately, even when task retries are enabled", async () => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  value.config.experiment.run.timeoutSeconds = 0.1;
  const prepare = value.components.environment.prepare.bind(value.components.environment);
  let calls = 0;
  let drained = false;
  value.components.environment.prepare = async (...args) => {
    if (++calls === 1) {
      try { await untilAborted(args[3]); } finally { drained = true; }
    }
    return prepare(...args);
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(result.run.status).toBe("error");
  expect(calls).toBe(1);
  expect(drained).toBe(true);
  const attempts = await value.components.store.listAttempts();
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.record).toMatchObject({ executionStatus: "timed-out", assessment: { status: "unavailable" } });
  expect(result.records[0]?.executionStatus).toBe("timed-out");
});

test("exhausted verifier timeouts are invalid even with a successful solve; other tasks continue", async () => {
  const value = await fixture();
  value.config.experiment.run.onError = "continue";
  const prepare = value.components.benchmark.prepare.bind(value.components.benchmark);
  value.components.benchmark.prepare = async (...args) => ({ ...await prepare(...args), phaseTimeoutSeconds: { verify: 0.03 } });
  const verify = value.components.benchmark.verify.bind(value.components.benchmark);
  let failures = 0;
  value.components.benchmark.verify = async (...args) => {
    if (args[0].input.id === "a") { failures++; await untilAborted(args[3]); }
    return verify(...args);
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(failures).toBe(1);
  expect(result.records[0]).toMatchObject({ executionStatus: "failed", result: { payload: { verdict: null } } });
  expect(harnessResult(result.records[0])?.solve).not.toBeNull();
  expect(computeSuccessRate(result)).toMatchObject({ denominator: 2, invalid: 1, passed: 2, rate: 1 });
  expect((await harborScore.calculate(result)).meanReward).toBe(1);
  expect(planResume(result.run, await value.components.store.listAttempts(), result.run.configFingerprint).restartUnitIds).toEqual(["a"]);
});

test("model service timeout is infrastructure, not an Agent deadline", async () => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  let calls = 0;
  value.components.solver.solve = async () => { calls++; throw new DOMException("model service unavailable", "TimeoutError"); };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  expect(calls).toBe(1);
  expect(result.records[0]).toMatchObject({ executionStatus: "failed", });
  expect(computeSuccessRate(result)).toMatchObject({ denominator: 0, invalid: 1, rate: null });
  expect((await harborScore.calculate(result)).meanReward).toBeNull();
});

test("user cancellation stays cancelled and never launches another attempt", async () => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  const controller = new AbortController();
  value.components.solver.solve = async () => { controller.abort(new Error("user cancelled")); throw controller.signal.reason; };
  const result = await runEngine({ ...value, signal: controller.signal });
  expect(result.run.status).toBe("cancelled");
  expect(result.records[0]?.executionStatus).toBe("cancelled");
  expect((result.records[0] ? attemptTimeoutKind(result.records[0]) : undefined)).toBeNull();
  expect(await value.components.store.listAttempts()).toHaveLength(1);
});

test("Ray infrastructure cancellation cannot be misclassified by an aborting harness's SOLVER_AGENT_TIMEOUT label", async () => {
  const value = await fixture();
  const controller = new AbortController();
  await value.components.store.create(value.config.experiment.output.directory, { ...storeRun, source, units: testUnits(["a"]) }, {});
  value.components.solver.solve = async () => {
    controller.abort(Object.assign(new Error("Ray coordinator heartbeat unavailable"), { code: "RAY_HEARTBEAT_TIMEOUT", origin: "infrastructure" }));
    throw Object.assign(new Error("harness stopped"), { code: "SOLVER_AGENT_TIMEOUT" });
  };
  const result = await runTask(onDemand({ runId: storeRun.runId, unitId: "a", attemptId: "first", ref: { id: "a", recordKey: "a" },
    configFingerprint: storeRun.configFingerprint }), value.components, source, controller.signal);
  expect(result).toMatchObject({ executionStatus: "failed", result: { payload: { verdict: null } } });
  expect(computeSuccessRate(await value.components.store.snapshot())).toMatchObject({ denominator: 0, invalid: 1 });
});

test.each(["outer-graded", "outer-ungraded", "unit-deadline", "failed"])("JiuwenSwarm %s preserves relay details through collection", async scenario => {
  const value = await fixture();
  value.config.experiment.run.unitIds = ["a"];
  const failed = scenario === "failed";
  const grade = scenario === "outer-graded";
  const unitDeadline = scenario === "unit-deadline";
  if (unitDeadline) value.config.experiment.run.timeoutSeconds = 0.5;
  value.config.experiment.protocolOptions = { scoreAfterSolveTimeout: grade, solveTimeoutSeconds: failed || unitDeadline ? 10 : 0.2 };
  const counts = { inputTokens: 20, outputTokens: 9, totalTokens: 29, cacheReadTokens: 8, reasoningTokens: 3 };
  const usage = { ...counts, modelUsage: { main: counts } };
  value.components.solver.solve = async (_input, _session, context) => {
    const base = { schema_version: "0.1", request_id: "r", session_id: "s" };
    const event = { ...base, sequence: 0, type: "event", event_type: "chat.delta", payload: { delta: "work", execution_id: "main" } };
    const terminal = { ...base, sequence: 1, type: "result", status: "failed", exit_code: 1, output: "work",
      error: { code: "RUNTIME_FAILED", message: "native failure" }, usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } };
    const stopped = Promise.withResolvers<void>();
    if (failed) stopped.resolve();
    return consumeJiuwenswarm({
      stdout: (async function* () {
        yield Buffer.from(JSON.stringify(event) + "\n");
        await stopped.promise;
        if (failed) yield Buffer.from(JSON.stringify(terminal) + "\n");
      })(),
      stderr: (async function* () {
        await stopped.promise;
        yield Buffer.from("EVALUATOR_MODEL_USAGE " + JSON.stringify({ requests: 2, reported: 2, usage }) + "\n");
      })(),
      done: stopped.promise.then(() => ({ code: failed ? 1 : null, signal: failed ? null : "SIGTERM" })),
      async stop() { stopped.resolve(); },
    }, context, "");
  };
  const result = await runEngine({ ...value, signal: new AbortController().signal });
  const attempt = result.records[0];
  expect(attempt).toMatchObject({
    executionStatus: failed ? "failed" : grade ? "completed" : "timed-out",
    errors: expect.arrayContaining([expect.objectContaining({ code: failed ? "INTERNAL_ERROR" : "SOLVER_AGENT_TIMEOUT" })]),
    result: { payload: { solve: { finalText: "", usage, observations: { incomplete: true } } } },
    accounting: { complete: false, modelUsage: usage.modelUsage, observations: expect.arrayContaining([
      expect.objectContaining({ id: "totalTokens", value: 29 }),
    ]) },
  });
  expect(value.events.includes("verify")).toBe(grade);
  if (!attempt) throw new Error("missing attempt");
  const directory = join(value.config.experiment.output.directory, result.run.runId, resultDirectory(result.run, attempt.key), "agent");
  const atif = JSON.parse(await readFile(join(directory, "trajectory.json"), "utf8"));
  expect(atif).toMatchObject({
    extra: { status: "failed", complete: false },
    final_metrics: { total_prompt_tokens: 20, total_completion_tokens: 9, total_cached_tokens: 8, extra: { total_tokens: 29 } },
  });
  expect(atif.steps.at(-1).extra.details.code).toBe(failed ? "INTERNAL_ERROR" : "SOLVER_AGENT_TIMEOUT");
  const session = await readFile(join(directory, "session.jsonl"), "utf8");
  expect(JSON.parse(session.trim().split("\n").at(-1) ?? "{}").usage).toEqual(usage);
});
