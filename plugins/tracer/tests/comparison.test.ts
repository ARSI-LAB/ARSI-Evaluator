import { expect, test } from "vitest";
import { population, prepareFeedback } from "../collector/aggregate.js";
import { buildConclusion, conclusionMarkdown } from "../collector/conclusion.js";
import { computeDelta } from "../collector/delta.js";
import { buildSignals, signalsToFindings } from "../collector/signals.js";
import { compareTasks } from "../collector/task-comparison.js";

type Outcome = { task_id: string; success: boolean | null; reward?: number | null; latency_ms?: number; cost_usd?: number };

function outcomes(passed: number, judged: number, total = 20): Outcome[] {
  return Array.from({ length: total }, (_, i) => ({
    task_id: String(i), success: i < judged ? i < passed : null,
  }));
}

function compare(current: Outcome[], parent: Outcome[]) {
  const run = { status: "finished", config: { protocol: "harness" }, fingerprint: "same", parent_id: "parent" };
  const { context } = prepareFeedback("run", run, [], current, {
    findRunByCandidate: () => ({ ...run, epoch: "base" }),
    listTraces: () => [],
    listOutcomes: () => parent,
  }, "zh");
  const { population: pop, signals, comparison } = context;
  const { delta, explain, matches } = comparison;
  if (!delta) throw new Error("missing parent comparison");
  const conclusion = buildConclusion("run", run, pop, signals, current, [], delta, matches, null, "zh");
  return { pop, delta, explain, conclusion };
}

test("losing all failed judgments cannot create improvement at the 20-pair boundary", () => {
  const parent = outcomes(20, 40, 40);
  const current = outcomes(20, 20, 40).reverse();
  const { delta, explain, conclusion } = compare(current, parent);
  expect(conclusion.verdict).toMatchObject({
    decision: "inconclusive", confidence: "low", reasons: [{ code: "judgment_set_changed" }],
  });
  expect(delta).toMatchObject({
    success_rate: 0.5, significant: false, significant_metrics: [],
    judgment_coverage: { parent: 1, current: 0.5, change: -0.5 },
    paired_success_rate: { samples: 20, parent: 1, current: 1, change: 0,
      improved: 0, regressed: 0, unchanged: 20, current_only: 0, parent_only: 20 },
  });
  expect(explain).toContain("共同判分");
  expect(explain).not.toContain("成功率变化显著");
  const md = conclusionMarkdown(conclusion, "zh");
  expect(md).toContain("共同判分");
  expect(md).toContain("-50.0pp");
  expect(md).not.toContain("metric_improvement");
  const reverse = compare(parent, current);
  expect(reverse.delta).toMatchObject({ success_rate: -0.5, significant: false,
    paired_success_rate: { samples: 20, change: 0, parent_only: 0, current_only: 20 } });
  expect(reverse.conclusion.verdict).toMatchObject({ decision: "inconclusive" });
});

test("equal coverage can still leave different tasks unjudged", () => {
  const parent = outcomes(20, 40, 60);
  const current = outcomes(40, 40, 60).map((row, i) => ({ ...row, task_id: String((i + 40) % 60) }));
  const { delta, conclusion } = compare(current, parent);
  expect(delta).toMatchObject({
    success_rate: 0.5, judgment_coverage: { change: 0 }, significant_metrics: [],
    paired_success_rate: { samples: 20, improved: 0, regressed: 0, current_only: 20, parent_only: 20 },
  });
  expect(conclusion.verdict).toMatchObject({ decision: "inconclusive" });
});

test("disjoint judgments give no paired rate, even with 20 judgments in each run", () => {
  const parent = outcomes(0, 20, 40);
  const current = outcomes(20, 20, 40).map((row, i) => ({ ...row, task_id: String((i + 20) % 40) }));
  const { delta, conclusion } = compare(current, parent);
  expect(delta).toMatchObject({
    success_rate: 1, significant_metrics: [], judgment_coverage: { change: 0 },
    paired_success_rate: { samples: 0, current: null, parent: null, change: null, current_only: 20, parent_only: 20 },
  });
  expect(conclusion.verdict).toMatchObject({ decision: "inconclusive", reasons: [{ code: "insufficient_samples" }] });
});

test("an unmatched verdict cannot be hidden by a faster run or a no-regression fallback", () => {
  const parent = outcomes(20, 40, 40).map(row => ({ ...row, latency_ms: 100 }));
  const current = outcomes(20, 39, 40).map(row => ({ ...row, latency_ms: 100 }));
  for (const latency_ms of [50, 100]) {
    const { delta, conclusion } = compare(current.map(row => ({ ...row, latency_ms })), parent);
    expect(delta.significant_metrics).toEqual(latency_ms === 50 ? ["p95_latency_ms"] : []);
    expect(conclusion.verdict).toMatchObject({ decision: "inconclusive", reasons: [{ code: "judgment_set_changed" }] });
  }
});

test("matched flips retain their direction and matching omissions do not fabricate changes", () => {
  const before = outcomes(10, 30, 40);
  const after = outcomes(20, 30, 40);
  const forward = compare(after, before);
  expect(forward.delta).toMatchObject({ paired_success_rate: {
    samples: 30, improved: 10, regressed: 0, unchanged: 20, change: 0.3333,
  } });
  expect(forward.conclusion.verdict).toMatchObject({ decision: "accept", reasons: [{ code: "task_improvement" }] });
  expect(compare(before, after).conclusion.verdict).toMatchObject({ decision: "reject", reasons: [{ code: "task_regression" }] });
  expect(compare(before, before).conclusion.verdict).toMatchObject({ reasons: [{ code: "no_regression" }] });
});

test("lost verifications cannot turn unchanged answers into a high-confidence improvement", () => {
  const parent = outcomes(8, 20);
  parent[10] = { task_id: "10", success: true };
  const current = outcomes(8, 10).map(row => ({ ...row, cost_usd: 0.1 }));
  const { pop, delta, explain, conclusion } = compare(current, parent);
  expect(pop).toMatchObject({ tasks: 20, successes: 8, success_samples: 10, missing_pass_fail: 10, success_rate: 0.8 });
  expect(delta).toMatchObject({
    success_rate: 0.35, significant: false,
    success_rate_ci: { current: [0.4902, 0.9433], parent: [0.2582, 0.6579], diff: [-0.0231, 0.5894] },
    values: { current: { success_samples: 10, cost_per_task: 0.1 }, parent: { success_samples: 20 } },
  });
  expect(explain).toContain("10/20");
  expect(conclusion).toMatchObject({
    metrics: { tasks: 20, success_samples: 10, cost_per_task: 0.1 },
    verdict: { decision: "inconclusive", reasons: [{ code: "insufficient_samples", evidence: { common_tasks: 10 } }] },
  });
  expect(conclusionMarkdown(conclusion, "zh")).toContain("10/20");
  expect(compare(parent, current).delta).toMatchObject({
    significant: false, success_rate_ci: { diff: [-0.5894, 0.0231] },
  });
});

test("the minimum for success rates applies to each side's measured pass/fail count", () => {
  const parent = outcomes(9, 20);
  const partial = outcomes(16, 19);
  const full = outcomes(16, 20, 30);
  expect(compare(partial, parent).delta).toMatchObject({
    success_rate_ci: { diff: [0.091, 0.6097] }, significant: false,
  });
  expect(compare(parent, partial).delta.significant).toBe(false);
  expect(compare(full, parent).delta).toMatchObject({
    significant: true, significant_metrics: ["success_rate"],
    success_rate_ci: { current: [0.584, 0.9193], diff: [0.0502, 0.5759] },
  });
  expect(compare(parent, parent).conclusion.verdict).toMatchObject({
    decision: "accept", confidence: "high", reasons: [{ code: "no_regression" }],
  });
});

test("overlapping IDs only count when the corresponding measurements exist on both sides", () => {
  const parent = outcomes(10, 20, 30);
  const current = outcomes(20, 20, 30).map((row, i) => ({ ...row, task_id: String((i + 20) % 30) }));
  expect(compare(current, parent).conclusion.verdict).toMatchObject({
    decision: "inconclusive", reasons: [{ code: "insufficient_samples", evidence: { common_tasks: 10 } }],
  });
  const two = outcomes(2, 2).map(row => ({ ...row, reward: 1 }));
  const one = outcomes(1, 2).map(row => ({ ...row, reward: 1 }));
  expect(compare(two, one).conclusion.verdict).toMatchObject({
    decision: "inconclusive", reasons: [{ code: "task_sample_too_small", evidence: { common_tasks: 2 } }],
  });
});

test("a rounded display rate cannot push a change under two percentage points over the threshold", () => {
  const base = outcomes(0, 20_001, 20_001);
  expect(compare(outcomes(400, 20_001, 20_001), base).delta.significant).toBe(false);
  expect(compare(outcomes(401, 20_001, 20_001), base).delta.significant).toBe(true);
});

test("continuous scores retain their own comparisons without inventing pass/fail results", () => {
  const empty = outcomes(0, 0);
  const { pop, delta, conclusion } = compare(empty, empty);
  expect(pop).toMatchObject({ tasks: 20, successes: 0, success_samples: 0, missing_pass_fail: 20, success_rate: null });
  expect(delta).toMatchObject({ success_rate: null, success_rate_ci: null, significant: false });
  expect(conclusion.verdict).toMatchObject({ decision: "inconclusive", confidence: "low" });
  const scores = empty.map(row => ({ ...row, reward: 0.8 }));
  const lower = scores.map(row => ({ ...row, reward: 0.5 }));
  expect(compare(lower, scores).conclusion).toMatchObject({
    metrics: { success_rate: null, reward_mean: 0.5 },
    verdict: { confidence: "high", reasons: [{ code: "reward_regression" }] },
  });
  expect(compare(lower.slice(0, 2), scores).conclusion.verdict).toMatchObject({
    confidence: "low", reasons: [{ code: "task_sample_too_small" }],
  });
});

test("latency uses timed samples and cannot make a small success sample significant", () => {
  const parent = outcomes(8, 20).map(row => ({ ...row, latency_ms: 100 }));
  const current = outcomes(8, 10).map(row => ({ ...row, latency_ms: 150 }));
  const { delta, conclusion } = compare(current, parent);
  expect(delta).toMatchObject({ significant: true, significant_metrics: ["p95_latency_ms"] });
  expect(conclusion.verdict).toMatchObject({
    decision: "reject", reasons: [{ code: "metric_regression", evidence: { changes: [{ metric: "p95_latency_ms" }] } }],
  });
  expect(compare([...current.slice(0, 19), { task_id: "19", success: null }], parent).delta.significant).toBe(false);
  const faster = current.map(row => ({ ...row, latency_ms: 50 }));
  // Verification can end early on error. Faster completion alone cannot establish a safe improvement.
  const partial = compare(faster, parent);
  expect(partial.delta.significant_metrics).toEqual(["p95_latency_ms"]);
  expect(partial.conclusion.verdict).toMatchObject({ decision: "inconclusive", reasons: [{ code: "insufficient_samples" }] });
  const measured = parent.map(row => ({ ...row, latency_ms: 50 }));
  expect(compare(measured, parent).conclusion.verdict).toMatchObject({
    decision: "accept", reasons: [{ code: "metric_improvement", evidence: { changes: [{ metric: "p95_latency_ms" }] } }],
  });
});

test("quality signals describe failures among judged tasks only", () => {
  const rows = outcomes(2, 10);
  const signals = buildSignals([], rows, population([], rows), "en");
  expect(signals.find(signal => signal.category === "quality")).toMatchObject({
    detail: expect.stringContaining("8 of 10"), evidence: { tasks: 20, success_samples: 10 },
  });
});

test("a rule-based fallback cannot appear as independent model evidence in the feedback verdict", () => {
  const rows = outcomes(9, 20);
  const pop = population([], rows);
  const run = { status: "finished" };
  const signals = buildSignals([], rows, pop);
  const findings = signalsToFindings(signals);
  const matches = compareTasks(rows, rows);
  const [delta] = computeDelta(run, pop, run, pop, "base", "en", matches);
  const verdict = (source: string | null) => buildConclusion("run", run, pop, signals, rows, [], delta,
    matches, source ? { source, findings } : null).verdict;
  expect(verdict("rules")).toEqual(verdict(null));
  expect(verdict("llm")).toMatchObject({ challenges: expect.arrayContaining([expect.objectContaining({ basis: "analysis" })]) });
});
