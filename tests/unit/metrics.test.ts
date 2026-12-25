import { tokenMeters } from "../../src/core/results/meters.js";
import { assertUsage } from "../../src/core/results/record-validation.js";
import { reporting as contribution } from "../../src/domains/harness/reporting.js";
import { testUnits } from "../fixtures/results/units.js";
import { fixtureFailure } from "../fixtures/results/store-fixture.js";
import { expect, test } from "vitest";
import { computeSuccessRate } from "../../src/plugins/metrics/success-rate.js";
import { computeDuration } from "../../src/plugins/metrics/duration.js";
import { computeUsage, UsageMetrics } from "../../src/plugins/metrics/usage.js";
import { HarborScoreMetrics } from "../../src/domains/harness/metrics/harbor-score.js";
const harborScore = new HarborScoreMetrics({ dimensions: [] });
import { aggregateMetrics } from "../../src/plugins/metrics/aggregate.js";
import { renderMarkdown as renderBase } from "../../src/plugins/reporters/markdown.js";
function renderMarkdown(snapshot: Parameters<typeof renderBase>[0], metrics: Parameters<typeof renderBase>[1], evidenceRoot = "") {
  return renderBase(snapshot, metrics, evidenceRoot, contribution.sections({ snapshot, metrics, evidenceRoot }), contribution.labels);
}
import { mixedSnapshot } from "../fixtures/results/mixed-run/fixture.js";
import { unitDigest } from "../../src/core/artifacts/artifacts.js";
import { classifyError } from "../../src/core/errors/classify.js";
import { harnessResult } from "../../src/domains/harness/result.js";
import { setHarnessVerdict } from "../fixtures/results/store-fixture.js";
import type { PreparationRound } from "../../src/core/contracts/result.js";

function preparationRound(id: string, startedAt = "2026-09-18T00:00:00.000Z"): PreparationRound {
  return {
    id, unitIds: ["pass"], policy: { version: "fixture", source: "fixture" }, timeoutPolicy: "unit-concurrency-v1", budgetSeconds: 60,
    startedAt, deadlineAt: "2026-09-18T00:01:00.000Z", finishedAt: "2026-09-18T00:00:10.000Z", status: "ready",
    units: [{ unitId: "pass", status: "ready", queuedAt: startedAt, startedAt,
      finishedAt: "2026-09-18T00:00:10.000Z", queueDurationMs: 20, durationMs: 7000,
      phaseDurationMs: { solve: 6000, verify: 1000 } }],
  };
}

test("scored cleanup failure remains in the denominator and reports its separate resource failure", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records = snapshot.records.slice(0, 1);
  snapshot.run.units = testUnits(["pass"]);
  snapshot.pendingUnitIds = [];
  snapshot.run.status = "error";
  const record = snapshot.records[0]!;
  record.errors = [classifyError(new DOMException("cleanup deadline", "TimeoutError"), { phase: "cleanup" })];
  record.cleanupStatus = "unconfirmed";
  expect(computeSuccessRate(snapshot)).toMatchObject({ denominator: 1, invalid: 0, passed: 1, rate: 1 });
  const report = renderMarkdown(snapshot, {});
  expect(report).toContain("| pass | completed | 1 |");
  expect(report).toContain("CLEANUP_TIMEOUT");
  expect(report).toContain("| 清理未确认 | 1 |");
});

test("markdown exposes nonfatal transfer warnings without changing metrics or claiming complete evidence", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records = snapshot.records.slice(0, 1); snapshot.run.units = testUnits(["pass"]);
  snapshot.pendingUnitIds = []; snapshot.run.status = "completed";
  const expected = computeSuccessRate(snapshot);
  Object.assign(snapshot.records[0]!, { warnings: [{ phase: "transfer", code: "TRANSFER_UNSAFE", message: '/app/venv/bin/python3 -> /usr/bin/python3 (absolute-target) <script>|[link](bad)' }] });
  const report = renderMarkdown(snapshot, {});
  expect(report).toContain("警告"); expect(report).toContain("/app/venv/bin/python3");
  expect(report).toContain("/usr/bin/python3"); expect(report).toContain("absolute-target");
  expect(report).not.toContain("<script>"); expect(report).not.toContain("[link](bad)");
  expect(report).not.toContain("运行与证据完整");
  expect(computeSuccessRate(snapshot)).toEqual(expected);
});

test("markdown distinguishes affected tasks from repeated errors and preserves historical timeout evidence", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records = snapshot.records.slice(0, 1);
  snapshot.run.units = testUnits(["pass"]); snapshot.pendingUnitIds = []; snapshot.run.status = "completed";
  const record = snapshot.records[0]!;
  record.executionStatus = "timed-out";
  record.stageDurationMs!.solve = 1234;
  Object.assign(harnessResult(record)!, { solve: null, verdict: null });
  record.assessment = { status: "valid", score: 0, passed: false };
  record.collection = { status: "partial", groups: { "execution-trace": { status: "partial", expected: 1, collected: 0, missing: 0, incomplete: 1 } } };
  record.errors = [
    fixtureFailure("solve", "SOLVER_AGENT_TIMEOUT", "Task deadline exceeded"),
    fixtureFailure("collect", "ARTIFACT_COLLECTION_INCOMPLETE", "Task evidence is missing or partial"),
    fixtureFailure("collect", "ARTIFACT_COLLECTION_INCOMPLETE", "Independent artifact export failed"),
    fixtureFailure("cleanup", "CLEANUP_FAILED", "Container cleanup failed"),
  ];
  record.cleanupStatus = "unconfirmed";
  const before = structuredClone(snapshot);
  const report = renderMarkdown(snapshot, {});
  expect(report).toContain("异常任务 1；错误记录 4（主流程 1；证据收集 2；资源清理 1）");
  expect(report).toContain("| execute | SOLVER_AGENT_TIMEOUT | 1 | 1 |");
  expect(report).toContain("| collect | ARTIFACT_COLLECTION_INCOMPLETE | 1 | 2 |");
  expect(report).toContain("| cleanup | CLEANUP_FAILED | 1 | 1 |");
  expect(report).toContain("| pass | timeout (agent) | 0 | 1.23 |");
  const taskRows = report.split("## Tasks")[1]?.split("\n## ")[0] ?? "";
  expect(taskRows).not.toContain("Task deadline exceeded");
  expect(taskRows).not.toContain("Task evidence is missing or partial");
  expect(taskRows.match(/ARTIFACT\\_COLLECTION\\_INCOMPLETE/gu)).toHaveLength(1);
  expect(snapshot).toEqual(before);
});

test("success denominator excludes explicit invalid attempts and retains pending tasks", () => {
  expect(computeSuccessRate(mixedSnapshot)).toEqual({ selected: 4, denominator: 3, invalid: 1, passed: 1, rate: 1 / 3, verified: 2, pending: 1 });
  const unsupported = structuredClone(mixedSnapshot); unsupported.records[2]!.executionStatus = "failed";
  expect(computeSuccessRate(unsupported)).toEqual(computeSuccessRate(mixedSnapshot));
});

test("WorkBuddy reward averages partial scores and counts missing attempts as zero", async () => {
  const snapshot = structuredClone(mixedSnapshot);
  setHarnessVerdict(snapshot.records[1]!, { score: 0.5, passed: false, details: { testStatus: "partial_pass" } });
  const metric = await harborScore.calculate(snapshot);
  expect(metric).toMatchObject({ selected: 4, denominator: 3, invalid: 1, verified: 2, passed: 1, meanReward: 0.5 });
  const rebuilt = await aggregateMetrics(snapshot, [harborScore]);
  expect(renderMarkdown(snapshot, rebuilt)).toContain("| 平均奖励 | 0.5 |");
  snapshot.records[0]!.executionStatus = "cancelled"; snapshot.records[0]!.assessment.status = "invalid";
  expect(await harborScore.calculate(snapshot)).toMatchObject({ verified: 1, passed: 0, meanReward: 0.25 });
});

test("a run with pass, wrong, error, unsupported and pending preserves all five statuses", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.run.units.push(...testUnits(["unsupported"]));
  snapshot.records.push({ ...structuredClone(snapshot.records[2]!), key: { runId: snapshot.run.runId, unitId: "unsupported", attemptId: "a4" }, executionStatus: "failed", assessment: { status: "unavailable", reason: "unsupported" }, errors: [fixtureFailure("prepare", "BENCHMARK_UNSUPPORTED", "unsupported")] });
  const metrics = computeSuccessRate(snapshot);
  expect(metrics).toEqual({ selected: 5, denominator: 3, invalid: 2, passed: 1, rate: 1 / 3, verified: 2, pending: 1 });
  const report = renderMarkdown(snapshot, { "success-rate": metrics });
  expect(report).toContain("执行失败 2"); expect(report).toContain("不支持 1"); expect(report).toContain("待运行 1");
});

test("empty statistics are unknown rather than manufactured zeros", () => {
  const empty = structuredClone(mixedSnapshot); empty.run.units = testUnits([]); empty.records = []; empty.pendingUnitIds = [];
  expect(computeSuccessRate(empty)).toEqual({ selected: 0, denominator: 0, invalid: 0, passed: 0, rate: null, verified: 0, pending: 0 });
  expect(computeDuration(empty).units).toEqual({ count: 0, minMs: null, maxMs: null, meanMs: null });
  expect(computeUsage(empty).inputTokens).toEqual({ total: null, covered: 0, partialAttempts: 0 });
  expect(renderMarkdown(empty, {})).toContain("有效评分覆盖率：0/0（未知）");
});

test("markdown coverage distinguishes scored wrong answers from invalid and pending tasks", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records[2]!.assessment.status = "invalid";
  const report = renderMarkdown(snapshot, {});
  expect(report).toContain("有效评分覆盖率：2/4（50.00%）");
  expect(report).toContain("| wrong | completed | 0 |");
});

test("a valid score survives a later cleanup failure but cancelled attempts are not scored", () => {
  const changed = structuredClone(mixedSnapshot);
  changed.records[0]!.errors = [fixtureFailure("cleanup", "CLEANUP_FAILED", "cleanup failed")];
  changed.records[0]!.cleanupStatus = "unconfirmed";
  expect(computeSuccessRate(changed).passed).toBe(1);
  changed.records[0]!.executionStatus = "cancelled"; changed.records[0]!.assessment.status = "invalid"; changed.pendingUnitIds.push("pass");
  expect(computeSuccessRate(changed)).toMatchObject({ passed: 0, verified: 1, pending: 2 });
});

test("wall time is separate from task and phase distributions", () => {
  const duration = computeDuration(mixedSnapshot);
  expect(duration.runWallTimeMs).toBe(100);
  expect(duration.units).toEqual({ count: 3, minMs: 20, maxMs: 100, meanMs: 160 / 3 });
  expect(duration.stages.solve).toEqual({ count: 2, minMs: 30, maxMs: 80, meanMs: 55 });
});

test("task rows display solve and verify seconds, preserve zero and leave missing or pending durations unknown", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records[1]!.stageDurationMs!.solve = 0;
  snapshot.records[1]!.stageDurationMs!.verify = 0;
  const report = renderMarkdown(snapshot, {});
  expect(report).toContain("| 任务 | 状态 | 评分 | 解题用时（秒） | 验证用时（秒） | 轨迹 / 产物 | 错误 | 证据 |");
  expect(report).toContain("| pass | completed | 1 | 0.08 | 0.01 |");
  expect(report).toContain("| wrong | completed | 0 | 0.00 | 0.00 |");
  expect(report).toContain("| error | invalid | — | — | — |");
  expect(report).toContain("| pending | pending | — | — | — | — | — | — |");
  expect(report).toContain(`[文件清单](tasks/${unitDigest("pass")}/attempts/a1/files.json)`);
  let columns: number | undefined;
  for (const line of report.split("\n")) {
    if (!line.startsWith("|")) { columns = undefined; continue; }
    const cells = line.split("|").length;
    if (columns === undefined) columns = cells;
    expect(cells).toBe(columns);
  }
});

test("markdown shows aggregate preparation timing without rounds or attempt details", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.run.preparationRounds = [preparationRound("first"), preparationRound("retry", "2026-09-18T00:00:01.000Z")];
  const report = renderMarkdown(snapshot, { duration: computeDuration(snapshot) });
  expect(report).toContain("| 环境准备耗时 | 9 秒 |");
  expect(report).toContain("| 解题 |");
  expect(report).not.toContain("轮次");
  expect(report).not.toContain("first");
  expect(report).not.toContain("retry");
  expect(report).not.toContain("历史 attempts");
  expect(renderMarkdown(mixedSnapshot, { duration: computeDuration(mixedSnapshot) })).not.toContain("环境准备耗时");
});

test("preparation reports actual capped environment budgets when timings are present", () => {
  const snapshot = structuredClone(mixedSnapshot);
  const round = preparationRound("current");
  round.budgetSeconds = null;
  round.deadlineAt = null;
  for (const task of round.units ?? []) task.environmentTimeouts = { solve: {
    baseSeconds: 600, concurrency: 32, multiplier: 10, timeoutSeconds: 6000,
    startedAt: round.startedAt, deadlineAt: "2026-09-18T01:40:00.000Z", finishedAt: round.finishedAt,
  } };
  snapshot.run.preparationRounds = [round];
  const report = renderMarkdown(snapshot, { duration: computeDuration(snapshot) });
  expect(report).toContain("实际环境时限（秒）");
  expect(report).toContain("| current | 未设置 | 600 | 32 | 10 | 6000 |");
});

test("usage distinguishes a known lower bound from complete request coverage", async () => {
  const snapshot = structuredClone(mixedSnapshot);
  const record = snapshot.records.find(item => item.accounting?.observations.some(meter => meter.id === "totalTokens" && meter.value !== null));
  if (!record?.accounting) throw new Error("Missing token fixture");
  record.accounting.complete = false;
  snapshot.records = [record];
  snapshot.run.units = snapshot.run.units.filter(unit => unit.id === record.key.unitId);
  snapshot.pendingUnitIds = [];
  const report = await new UsageMetrics().compute(snapshot);
  expect(report.value.totalTokens).toEqual({ total: 7, covered: 1, partialAttempts: 1 });
  expect(report.files[0]?.status).toBe("partial");
});

test("usage preserves field-specific coverage and does not infer missing totals", () => {
  expect(computeUsage(mixedSnapshot)).toMatchObject({
    cacheHitRate: null, uncachedInputTokens: null, cacheReadTokens: { total: null, covered: 0 },
    selected: 4, recorded: 3,
    inputTokens: { total: 5, covered: 1, partialAttempts: 0 }, outputTokens: { total: 5, covered: 2, partialAttempts: 0 },
    totalTokens: { total: 7, covered: 1, partialAttempts: 0 },
  });
  const unknown = structuredClone(mixedSnapshot); for (const record of unknown.records) delete record.accounting;
  expect(computeUsage(unknown).totalTokens).toEqual({ total: null, covered: 0, partialAttempts: 0 });
});

test("duplicate or foreign records cannot inflate aggregate scores", () => {
  const duplicate = structuredClone(mixedSnapshot); duplicate.records.push(duplicate.records[0]!);
  expect(() => computeSuccessRate(duplicate)).toThrow(/duplicate/i);
  const foreign = structuredClone(mixedSnapshot); foreign.records[0]!.key.unitId = "foreign";
  expect(() => computeUsage(foreign)).toThrow(/selected/i);
});

test("duplicate metric names fail before any plugin runs", async () => {
  let calls = 0; const plugin = { name: "duplicate", async compute() { calls++; return { value: null, files: [] }; } };
  await expect(aggregateMetrics(mixedSnapshot, [plugin, plugin])).rejects.toThrow(/duplicate/i);
  expect(calls).toBe(0);
});

test("each metric sees the same snapshot even if another plugin mutates its input", async () => {
  const metrics = await aggregateMetrics(mixedSnapshot, [
    { name: "mutates", async compute(snapshot) { snapshot.run.units.length = 0; return { value: null, files: [] }; } },
    { name: "count", async compute(snapshot) { return { value: snapshot.run.units.length, files: [] }; } },
  ]);
  expect(metrics.count).toBe(4); expect(mixedSnapshot.run.units.map(unit => unit.id)).toHaveLength(4);
});

test("markdown shows incompleteness, snapshot identity and safe relative evidence links", () => {
  const malicious = structuredClone(mixedSnapshot);
  const unitId = "[click](file:///secret)|<script>\nnext";
  malicious.run.units[0] = testUnits([unitId])[0]!; malicious.records[0]!.key.unitId = unitId;
  const markdown = renderMarkdown(malicious, { "success-rate": computeSuccessRate(malicious) });
  expect(markdown).toContain("未完成"); expect(markdown).toContain("locked");
  expect(markdown).toContain(`tasks/${unitDigest(unitId)}/attempts/a1/result.json`);
  expect(markdown).not.toContain("[click]("); expect(markdown).not.toContain("<script>");
  expect(markdown).toContain("ENV\\_PREPARATION\\_FAILED");
  expect(markdown).not.toContain("fixture failure");
});

test("markdown includes a useful redacted configuration summary", () => {
  const snapshot = structuredClone(mixedSnapshot);
  Object.assign(snapshot.run, { configSummary: { model: { name: "actual-model", apiKey: "NEVER_PRINT" }, benchmark: "gsm8k", executor: "simpleagent", scheduler: "local" } });
  const markdown = renderMarkdown(snapshot, {});
  expect(markdown).toContain("actual-model"); expect(markdown).toContain("gsm8k"); expect(markdown).toContain("simpleagent");
  expect(markdown).not.toContain("NEVER_PRINT");
});

test("score-free verdicts keep correctness metrics and leave reward unknown rather than zero", async () => {
  const snapshot = structuredClone(mixedSnapshot);
  for (const record of snapshot.records) if (record.assessment.status === "valid") {
    delete record.assessment.score;
    delete harnessResult(record)?.verdict?.score;
  }
  expect(computeSuccessRate(snapshot)).toEqual(computeSuccessRate(mixedSnapshot));
  expect(await harborScore.calculate(snapshot)).toMatchObject({ selected: 4, denominator: 3, invalid: 1, verified: 2, meanReward: null });
  const report = renderMarkdown(snapshot, { "success-rate": computeSuccessRate(snapshot) });
  expect(report).toContain("| pass | completed | — |"); expect(report).toContain("| wrong | completed | — |");
  const mixed = structuredClone(mixedSnapshot); const partial = mixed.records[1]!;
  if (partial.assessment.status === "valid") delete partial.assessment.score;
  delete harnessResult(partial)?.verdict?.score;
  expect(await harborScore.calculate(mixed)).toMatchObject({ verified: 2, meanReward: null });
});


test("Harbor reward dimensions use the run denominator and preserve missing dimensions as unknown", async () => {
  const snapshot = structuredClone(mixedSnapshot);
  harnessResult(snapshot.records[0])!.verdict!.details = { rewards: { f2p: 1, p2p: 1 } };
  harnessResult(snapshot.records[1])!.verdict!.details = { rewards: { f2p: 0.5 } };
  const metric = new HarborScoreMetrics({ dimensions: ["f2p", "p2p", "missing"] });
  expect(await metric.calculate(snapshot)).toMatchObject({ denominator: 3, dimensions: { f2p: 0.5, p2p: null, missing: null } });
});

test("overview excludes a retained verdict from an invalid result", () => {
  const snapshot = structuredClone(mixedSnapshot);
  snapshot.records[0]!.assessment.status = "invalid";
  snapshot.records[0]!.executionStatus = "cancelled";
  const report = renderMarkdown(snapshot, { "success-rate": computeSuccessRate(snapshot) });
  expect(report).toContain("| 答对 / 答错 | 0 / 1 |");
});

test("the report separates selected results from retry costs and uses weighted cache hits", async () => {
  const snapshot = structuredClone(mixedSnapshot);
  const selected = snapshot.records[0]!;
  const previous = structuredClone(snapshot.records[2]!);
  previous.key = { ...selected.key, attemptId: "previous" };
  const final = { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000,
    cacheReadTokens: 700_000, cacheWriteTokens: 0, reasoningTokens: 80_000, costUsd: 0.25 };
  const retry = { inputTokens: 300_000, outputTokens: 50_000, totalTokens: 350_000,
    cacheReadTokens: 200_000, cacheWriteTokens: 1_000, reasoningTokens: 40_000, costUsd: 0.125 };
  selected.accounting = tokenMeters({ usage: { ...final, modelUsage: { main: final } }, complete: true, cost: null, currency: null });
  previous.accounting = tokenMeters({ usage: { ...retry, modelUsage: { fallback: retry } }, complete: false, cost: null, currency: null });
  snapshot.records = [selected];
  snapshot.run.units = snapshot.run.units.slice(0, 1);
  snapshot.pendingUnitIds = [];
  snapshot.attemptHistory = [previous, selected].map((record, i) => ({
    key: record.key, ordinal: i + 1, record, allocatedAt: record.startedAt,
  }));
  const metrics = await aggregateMetrics(snapshot, [new UsageMetrics()]);
  expect(metrics.usage).toMatchObject({ tokenAccountingCompleteness: 1, cacheHitRate: 0.7,
    modelUsage: { main: final }, costUsd: { total: 0.25 } });
  expect(metrics["attempt-accounting"]).toMatchObject({ usage: { cacheHitRate: 9 / 13,
    tokenAccountingCompleteness: 0.5, costUsd: { total: 0.375 }, modelUsage: { main: final, fallback: retry } } });
  const report = renderMarkdown(snapshot, metrics);
  for (const row of ["Input Tokens | 1,000,000 | 1,300,000", "Cached Input Tokens | 700,000 | 900,000",
    "Uncached Input Tokens | 300,000 | 400,000", "Output Tokens | 100,000 | 150,000",
    "Reasoning Tokens | 80,000 | 120,000", "**Total Tokens** | 1,100,000 | 1,450,000",
    "Cache Hit Rate | 70.00% | 69.23%", "Token Accounting Completeness | 100.00% | 50.00%",
    "Cache Write Tokens | 0 | 1,000", "Cost (USD) | 0.25 | 0.375", "fallback | — | 350,000"]) expect(report).toContain(row);
  snapshot.attemptHistory.unshift({ key: { ...previous.key, attemptId: "lost" },
    ordinal: 3, record: null, allocatedAt: previous.startedAt });
  const cumulative = await aggregateMetrics(snapshot, []);
  expect(cumulative["attempt-accounting"]).toMatchObject({ usage: { tokenAccountingCompleteness: 1 / 3, incompleteRecords: 2 } });
  const lost = { ...snapshot, records: [], attemptHistory: snapshot.attemptHistory.slice(0, 1) };
  const empty = await aggregateMetrics(lost, [new UsageMetrics()]);
  expect(empty["attempt-accounting"]).toMatchObject({ usage: { tokenAccountingCompleteness: 0, incompleteRecords: 1 } });
  expect(renderMarkdown(lost, empty)).toContain("Token Accounting Completeness | 0.00% | 0.00%");
  expect(renderMarkdown(lost, empty)).toContain("覆盖记录 | 0 / 1 | 0 / 1");
  const onlyTotal = { ...selected, accounting: tokenMeters({ usage: {
    inputTokens: null, outputTokens: null, totalTokens: 110 }, complete: true, cost: null, currency: null }) };
  const partial = { ...snapshot, records: [onlyTotal], attemptHistory: [{ key: onlyTotal.key, ordinal: 1,
    record: onlyTotal, allocatedAt: onlyTotal.startedAt }] };
  const reportPartial = renderMarkdown(partial, await aggregateMetrics(partial, [new UsageMetrics()]));
  expect(reportPartial).toContain("不完整记录 | 1 | 1");
  expect(reportPartial).toContain("| **未归属** | 110 | 110 |");
  expect(report).not.toContain("**未归属**");
  const mixed = { ...partial, attemptHistory: [
    { key: previous.key, ordinal: 1, record: previous, allocatedAt: previous.startedAt },
    { ...partial.attemptHistory[0]!, ordinal: 2 },
  ] };
  const summary = await aggregateMetrics(mixed, [new UsageMetrics()]);
  expect(summary.usage).toMatchObject({ unattributedTokens: 110 });
  expect(summary["attempt-accounting"]).toMatchObject({ usage: { unattributedTokens: 110, modelUsage: { fallback: retry } } });
  expect(renderMarkdown(mixed, summary)).toContain("| **未归属** | 110 | 110 |");
});

test("absent optional counters stay unknown and reported zero is a valid cache miss", () => {
  const snapshot = structuredClone(mixedSnapshot);
  const counts = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
  assertUsage(counts);
  assertUsage({ ...counts, cacheWriteTokens: null, cacheReadTokens: 0, reasoningTokens: 2, costUsd: 0 });
  for (const invalid of [{ reasoningTokens: 3 }, { cacheReadTokens: -1 }, { costUsd: Infinity },
    { modelUsage: { test: { ...counts, outputTokens: 0.5 } } }]) expect(() => assertUsage({ ...counts, ...invalid })).toThrow();
  snapshot.run.units = snapshot.run.units.slice(0, 2);
  snapshot.records = snapshot.records.slice(0, 2);
  snapshot.pendingUnitIds = [];
  for (const record of snapshot.records)
    record.accounting = tokenMeters({ usage: { ...counts, cacheReadTokens: 0 }, complete: true, cost: null, currency: null });
  expect(computeUsage(snapshot)).toMatchObject({ uncachedInputTokens: 20, cacheHitRate: 0, tokenAccountingCompleteness: 1,
    reasoningTokens: { total: null }, costUsd: { total: null } });
  snapshot.records[1]!.accounting = tokenMeters({ usage: counts, complete: true, cost: null, currency: null });
  expect(computeUsage(snapshot)).toMatchObject({ uncachedInputTokens: null, cacheHitRate: null, tokenAccountingCompleteness: 1,
    cacheReadTokens: { total: 0, covered: 1 } });
});
