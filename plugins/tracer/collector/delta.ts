/** Population deltas, attribution and confidence intervals between an epoch and its parent. */
import { attribution } from "./attribution.js";
import { type Lang, msg } from "./i18n.js";
import { round } from "./num.js";
import type { TaskComparison } from "./task-comparison.js";

export const MIN_TASKS = 20;
export const SUCCESS_EPS = 0.02;
const LATENCY_REL = 0.1;
const CI_Z = 1.959963984540054; // 95% two-sided

type Obj = Record<string, unknown>;
type Interval = [number, number];

interface StoreLike {
  findRunByCandidate(candidateId: string, excludeEpoch?: string | null): Obj | null;
}

function asObject(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

function diff(current: unknown, previous: unknown): number | null {
  if (!isNumber(current) || !isNumber(previous)) return null;
  return round(current - previous, 4);
}

/** Adaptive millisecond units: values like 2270415ms are unreadable as raw milliseconds. */
function fmtMs(value: unknown, signed = false): string {
  if (!isNumber(value)) return "—";
  const sign = signed && value > 0 ? "+" : "";
  if (Math.abs(value) < 1000) return `${sign}${value.toFixed(0)} ms`;
  if (Math.abs(value) < 60000) return `${sign}${(value / 1000).toFixed(1)} s`;
  return `${sign}${(value / 60000).toFixed(1)} min`;
}

function costPerTask(population: Obj): number | null {
  const cost = population.cost_usd;
  const tasks = Number(population.tasks ?? 0);
  if (!isNumber(cost) || tasks <= 0) return null;
  return round(cost / tasks, 6);
}

/** Wilson interval for the measured pass/fail results, before display rounding. */
function wilson(p: number, n: number): Interval {
  const z2 = CI_Z ** 2;
  const center = (p * n + z2 / 2) / (n + z2);
  const half = CI_Z * Math.sqrt(n * p * (1 - p) + z2 / 4) / (n + z2);
  return [center - half, center + half];
}

function compareSuccess(current: Obj, parent: Obj) {
  const { successes: k1, success_samples: n1 } = current;
  const { successes: k2, success_samples: n2 } = parent;
  if (!isNumber(k1) || !isNumber(n1) || !isNumber(k2) || !isNumber(n2) || n1 <= 0 || n2 <= 0) return null;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const w1 = wilson(p1, n1);
  const w2 = wilson(p2, n2);
  // Newcombe's interval for p1 - p2 uses the unrounded Wilson bounds.
  const change = (k1 * n2 - k2 * n1) / (n1 * n2);
  const low = change - Math.hypot(p1 - w1[0], w2[1] - p2);
  const high = change + Math.hypot(w1[1] - p1, p2 - w2[0]);
  return {
    change: round(change, 4),
    significant: n1 >= MIN_TASKS && n2 >= MIN_TASKS && Math.abs(change) >= SUCCESS_EPS && (low > 0 || high < 0),
    interval: {
      confidence: 0.95,
      current: w1.map(value => round(value, 4)),
      parent: w2.map(value => round(value, 4)),
      diff: [round(low, 4), round(high, 4)],
    },
  };
}

function significantLatency(current: Obj, parent: Obj): boolean {
  const before = parent.p95_latency_ms;
  const after = current.p95_latency_ms;
  return Number(current.latency_samples) >= MIN_TASKS && Number(parent.latency_samples) >= MIN_TASKS &&
    isNumber(before) && isNumber(after) && before > 0 && Math.abs(after - before) / before >= LATENCY_REL;
}

function judgmentCoverage(current: Obj, parent: Obj) {
  const rate = (pop: Obj) => isNumber(pop.success_samples) && isNumber(pop.tasks) && pop.tasks > 0
    ? pop.success_samples / pop.tasks : null;
  const after = rate(current);
  const before = rate(parent);
  return {
    current: after === null ? null : round(after, 4),
    parent: before === null ? null : round(before, 4),
    change: diff(after, before),
  };
}

function successRateNote(
  current: Obj,
  parent: Obj,
  paired: TaskComparison["paired"] | null,
  coverageChange: number | null,
  significant: boolean,
  lang: Lang,
): string {
  if (!current.success_samples && !parent.success_samples) {
    return msg(lang, "Neither run has pass/fail results. Success rate is unavailable.", "两轮均无对错判定，无法比较成功率。");
  }
  const before = `${parent.success_samples}/${parent.tasks}`;
  const after = `${current.success_samples}/${current.tasks}`;
  let note = msg(lang, `${before} tasks had pass/fail results in the parent run and ${after} in this run. `,
    `上轮有 ${before} 道题能判定对错，本轮有 ${after} 道。`);
  if (coverageChange !== null && coverageChange !== 0) {
    const change = signedPp(coverageChange * 100);
    note += msg(lang, `Judgment coverage changed by ${change}. `, `判分覆盖率变化 ${change}。`);
  }
  if (!paired) return note + msg(lang, "Task IDs are needed to compare results.", "缺少逐题记录，无法比较判分。");
  if (paired.change !== null) {
    const change = signedPp(paired.change * 100);
    note += msg(lang,
      `On the ${paired.samples} tasks judged in both runs, the pass rate changed by ${change}. ` +
        `${paired.improved} improved, ${paired.regressed} regressed and ${paired.unchanged} were unchanged. `,
      `共同判分 ${paired.samples} 道，成功率变化 ${change}。其中 ${paired.improved} 道由错变对，` +
        `${paired.regressed} 道由对变错，${paired.unchanged} 道不变。`);
  } else {
    note += msg(lang, "No tasks were judged in both runs. ", "两轮没有共同判分的题目。");
  }
  if (paired.parent_only || paired.current_only) {
    note += msg(lang,
      `${paired.parent_only} tasks were judged only in the parent run and ${paired.current_only} only in this run. ` +
        "The overall rates cover different tasks and cannot establish a change in performance. ",
      `仅上轮判分 ${paired.parent_only} 道，仅本轮判分 ${paired.current_only} 道。两轮判分的题目不同，不能根据整体成功率判断能力变化。`);
  }
  if (paired.samples < MIN_TASKS) {
    return note + msg(lang, `Comparing success rates requires at least ${MIN_TASKS} tasks judged in both runs.`,
      `比较成功率至少需要 ${MIN_TASKS} 道共同判分的题目。`);
  }
  if (paired.parent_only || paired.current_only) return note.trimEnd();
  return note + (significant
    ? msg(lang, "The success-rate change is significant.", "成功率变化显著。")
    : msg(lang, "The success-rate change is not significant.", "成功率变化未达到显著性要求。"));
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function signedPp(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}pp`;
}

function explain(current: Obj, parent: Obj, delta: Obj, parentEpoch: string, lang: Lang): string {
  const bits: string[] = [];
  const paren = (text: string): string => (lang === "zh" ? `（${text}）` : ` (${text})`);
  if (delta.success_rate !== null && delta.success_rate !== undefined) {
    bits.push(
      msg(
        lang,
        `success rate ${pct(Number(parent.success_rate))} → ${pct(Number(current.success_rate))}${paren(signedPp(Number(delta.success_rate) * 100))}`,
        `成功率 ${pct(Number(parent.success_rate))} → ${pct(Number(current.success_rate))}（${signedPp(Number(delta.success_rate) * 100)}）`,
      ),
    );
  }
  if (delta.p50_latency_ms !== null && delta.p50_latency_ms !== undefined) {
    bits.push(
      `P50 ${fmtMs(delta.p50_latency_ms, true)}${paren(`${fmtMs(parent.p50_latency_ms)} → ${fmtMs(current.p50_latency_ms)}`)}`,
    );
  }
  if (delta.p95_latency_ms !== null && delta.p95_latency_ms !== undefined) {
    bits.push(
      `P95 ${fmtMs(delta.p95_latency_ms, true)}${paren(`${fmtMs(parent.p95_latency_ms)} → ${fmtMs(current.p95_latency_ms)}`)}`,
    );
  }
  if (delta.cost_per_task !== null && delta.cost_per_task !== undefined) {
    bits.push(
      msg(
        lang,
        `cost per task $${Number(costPerTask(parent)).toFixed(4)} → $${Number(costPerTask(current)).toFixed(4)}`,
        `单任务成本 $${Number(costPerTask(parent)).toFixed(4)} → $${Number(costPerTask(current)).toFixed(4)}`,
      ),
    );
  }
  if (delta.steps_mean !== null && delta.steps_mean !== undefined) {
    bits.push(
      msg(
        lang,
        `mean steps ${Number(parent.steps_mean).toFixed(2)} → ${Number(current.steps_mean).toFixed(2)}`,
        `平均步数 ${Number(parent.steps_mean).toFixed(2)} → ${Number(current.steps_mean).toFixed(2)}`,
      ),
    );
  }
  const summary = bits.length
    ? msg(lang, `Compared with ${parentEpoch}, ${bits.join(", ")}.`, `与上轮 ${parentEpoch} 相比，${bits.join("，")}。`)
    : msg(lang, `No comparable core metrics for ${parentEpoch}.`, `与上轮 ${parentEpoch} 没有可比的核心指标。`);
  return [summary, delta.success_rate_note, asObject(delta.attribution).note].join(lang === "zh" ? "" : " ");
}

/** Resolve the parent epoch through runs.candidate_id. */
export function findParent(store: StoreLike | null, epoch: string, run: Obj | null): [string | null, Obj | null] {
  const parentId = asObject(run).parent_id;
  if (!parentId || store === null) return [null, null];
  const row = store.findRunByCandidate(String(parentId), epoch);
  if (!row) return [null, null];
  return [String(row.epoch), row];
}

function comparisonValues(population: Obj): Obj {
  return {
    successes: population.successes,
    success_samples: population.success_samples,
    success_rate: population.success_rate,
    latency_samples: population.latency_samples,
    p50_latency_ms: population.p50_latency_ms,
    p95_latency_ms: population.p95_latency_ms,
    cost_per_task: costPerTask(population),
    steps_mean: population.steps_mean,
  };
}

export function computeDelta(
  currentRun: Obj | null,
  currentPopulation: Obj,
  parentRun: Obj | null,
  parentPopulation: Obj,
  parentEpoch: string,
  lang: Lang = "en",
  matches: TaskComparison | null = null,
): [Obj, string] {
  const changes = attribution(currentRun, parentRun, lang);
  const comparison = {
    parent_epoch: parentEpoch,
    samples: { current: currentPopulation.tasks, parent: parentPopulation.tasks },
    values: { current: comparisonValues(currentPopulation), parent: comparisonValues(parentPopulation) },
    attribution: changes,
  };
  if (changes.blocked_by) {
    return [{
      ...comparison, success_rate: null, success_rate_ci: null, success_rate_note: null,
      paired_success_rate: null, judgment_coverage: null, p50_latency_ms: null,
      p95_latency_ms: null, cost_per_task: null, steps_mean: null, significant_metrics: [], significant: false,
    }, changes.note];
  }
  const success = compareSuccess(currentPopulation, parentPopulation);
  const coverage = judgmentCoverage(currentPopulation, parentPopulation);
  const paired = matches?.paired ?? null;
  // The interval describes the two overall rates. It cannot establish a gain on a different set of tasks.
  const comparable = paired !== null && paired.parent_only === 0 && paired.current_only === 0;
  const significant = comparable && Boolean(success?.significant);
  const metrics: string[] = [];
  if (significant) metrics.push("success_rate");
  if (significantLatency(currentPopulation, parentPopulation)) metrics.push("p95_latency_ms");
  const delta = {
    ...comparison,
    success_rate: success?.change ?? null,
    success_rate_ci: success?.interval ?? null,
    paired_success_rate: paired,
    judgment_coverage: coverage,
    success_rate_note: successRateNote(currentPopulation, parentPopulation, paired, coverage.change, significant, lang),
    p50_latency_ms: diff(currentPopulation.p50_latency_ms, parentPopulation.p50_latency_ms),
    p95_latency_ms: diff(currentPopulation.p95_latency_ms, parentPopulation.p95_latency_ms),
    cost_per_task: diff(costPerTask(currentPopulation), costPerTask(parentPopulation)),
    steps_mean: diff(currentPopulation.steps_mean, parentPopulation.steps_mean),
    significant_metrics: metrics,
    significant: metrics.length > 0,
  };
  return [delta, explain(currentPopulation, parentPopulation, delta, parentEpoch, lang)];
}
