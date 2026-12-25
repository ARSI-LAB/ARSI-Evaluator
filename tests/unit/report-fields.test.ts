import { expect, test } from "vitest";
import { storeRecord, storeRun, setHarnessVerdict } from "../fixtures/results/store-fixture.js";
import { computeSuccessRate } from "../../src/plugins/metrics/success-rate.js";
import { HarborScoreMetrics } from "../../src/domains/harness/metrics/harbor-score.js";
import { renderMarkdown } from "../../src/plugins/reporters/markdown.js";
import { renderMetrics, readableDuration } from "../../src/plugins/reporters/fields.js";

test("human metrics show scores and usage without field paths or explanations", () => {
  const metrics = { "success-rate": { selected: 90, denominator: 90, passed: 51, rate: 51 / 90, invalid: 0, pending: 0 },
    usage: { selected: 90, inputTokens: { total: 168034992, covered: 85 }, outputTokens: { total: 1931853, covered: 85 },
      totalTokens: { total: 169966845, covered: 85 } },
    "attempt-accounting": { attempts: 90, partialAttempts: 5, meters: [
      { id: "totalTokens", unit: "token", source: "executor", total: 264392856, covered: 90 },
      { id: "cost", unit: "USD", source: "executor", total: 12.5, covered: 85 }] } };
  const original = structuredClone(metrics);
  const markdown = renderMetrics(metrics).join("\n");
  expect(markdown).toContain("| 正确率 | 56.67% |");
  expect(markdown).toContain("| 指标 | 最终结果 | 运行累计（含重试） |");
  expect(markdown).toContain("| Input Tokens | 168,034,992 | — |");
  expect(markdown).toContain("| **Total Tokens** | 169,966,845 | 264,392,856 |");
  expect(markdown).toContain("| 覆盖记录 | 85 / 90 | 90 / 90 |");
  expect(markdown).toContain("| 不完整记录 | — | 5 |");
  expect(markdown).not.toContain("/success-rate");
  expect(markdown).not.toContain("attempt");
  expect(markdown).not.toContain("原始字段");
  expect(markdown).not.toContain("费用");
  expect(markdown).not.toContain("USD");
  expect(metrics).toEqual(original);
});

test("unknown plugin metrics remain readable and escaped without changing zero or missing values", () => {
  const markdown = renderMetrics({ custom: { zero: 0, missing: null, flag: false,
    message: '<script>|[bad](https://invalid) next' } }).join("\n");
  expect(markdown).toContain("| custom.zero | 0 |");
  expect(markdown).toContain("| custom.missing | — |");
  expect(markdown).toContain("| custom.flag | false |");
  expect(markdown).not.toContain("<script>");
  expect(markdown).not.toContain("[bad](https://invalid)");
  expect(readableDuration(55)).toBe("55 毫秒");
  expect(readableDuration(0)).toBe("0 秒");
});

test("a pending-only denominator stays in JSON without presenting a measured zero in Markdown", async () => {
  const snapshot = { run: storeRun, pendingUnitIds: storeRun.units.map(unit => unit.id), records: [], digest: "initial" };
  const metrics = { "success-rate": computeSuccessRate(snapshot),
    "harbor-score": await new HarborScoreMetrics({ dimensions: [] }).calculate(snapshot) };
  const report = renderMarkdown(snapshot, metrics);
  expect(metrics["success-rate"]).toMatchObject({ denominator: 2, rate: 0, verified: 0, pending: 2 });
  expect(metrics["harbor-score"].meanReward).toBe(0);
  expect(report).toContain("暂无有效判分");
  expect(report).toContain("待运行题目仍计入分母");
  expect(report).toContain("| 正确率 | — |");
  expect(report).toContain("| 平均奖励 | — |");
  expect(report).not.toContain("**正确率 0.00%");
  expect(report).not.toContain("记录耗时为");

  const wrong = storeRecord();
  setHarnessVerdict(wrong, { passed: false, score: 0, details: {} });
  const partial = { ...snapshot, records: [wrong], pendingUnitIds: ["b"] };
  const graded = renderMarkdown(partial, { "success-rate": computeSuccessRate(partial),
    "harbor-score": await new HarborScoreMetrics({ dimensions: [] }).calculate(partial) });
  expect(graded).toContain("**正确率 0.00%（0/2）**");
  expect(graded).toContain("| 平均奖励 | 0 |");
  expect(graded).not.toContain("暂无有效判分");
});

test("large differences between recorded duration and UTC span are disclosed without changing elapsed time", () => {
  const render = (durationMs: number, finishedAt: string) => renderMarkdown({
    run: { ...storeRun, finishedAt, durationMs }, pendingUnitIds: storeRun.units.map(unit => unit.id),
    records: [], digest: "timing",
  }, {});
  const end = "2026-09-18T00:01:37.000Z";
  expect(render(100000, end)).toContain("UTC 起止时间相差 97.00 秒，记录耗时为 100.00 秒");
  expect(render(100000, end)).toContain("| 总耗时 | 1 分 40 秒 |");
  expect(render(97120, end)).not.toContain("记录耗时为");
  expect(render(0, "2026-09-17T23:59:59.900Z")).toContain("记录耗时为");
});
