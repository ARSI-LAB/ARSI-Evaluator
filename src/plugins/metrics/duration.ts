import { coverage, definition, metricFile } from "./files.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { PreparationRound, ResultSnapshot } from "../../core/contracts/result.js";
import { selectedRecords } from "./records.js";

function distribution(values: number[]) {
  return {
    count: values.length,
    minMs: values.length ? values.reduce((a, b) => Math.min(a, b)) : null,
    maxMs: values.length ? values.reduce((a, b) => Math.max(a, b)) : null,
    meanMs: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
  };
}

function observedConcurrency(intervals: { startedAt: string | null; finishedAt: string | null }[]): number | null {
  const events = intervals.flatMap(interval => {
    if (interval.startedAt === null || interval.finishedAt === null) return [];
    const start = Date.parse(interval.startedAt), end = Date.parse(interval.finishedAt);
    return end > start ? [{ at: start, change: 1 }, { at: end, change: -1 }] : [];
  });
  if (!events.length) return null;
  events.sort((a, b) => a.at - b.at || a.change - b.change);
  let active = 0, peak = 0;
  for (const event of events) { active += event.change; peak = Math.max(peak, active); }
  return peak;
}

function preparationMetrics(round: PreparationRound) {
  return {
    id: round.id, status: round.status, budgetSeconds: round.budgetSeconds,
    timeoutPolicy: round.timeoutPolicy,
    ...(round.nodeConcurrency ? { nodeConcurrency: round.nodeConcurrency } : {}),
    wallTimeMs: round.finishedAt === null ? null : Date.parse(round.finishedAt) - Date.parse(round.startedAt),
    ...(round.units ? {
      mode: round.mode ?? "batch", concurrency: round.concurrency ?? 1,
      observedPreparationConcurrency: observedConcurrency(round.units),
      queued: distribution(round.units.flatMap(task => task.queueDurationMs === null ? [] : [task.queueDurationMs])),
      units: distribution(round.units.flatMap(task => task.durationMs === null ? [] : [task.durationMs])),
      environmentTimeouts: round.units.flatMap(task => Object.entries(task.environmentTimeouts ?? {}).map(([phase, timing]) =>
        ({ unitId: task.unitId, phase, ...timing }))),
      environments: Object.fromEntries([...new Set(round.units.flatMap(unit => Object.keys(unit.phaseDurationMs)))].map(phase => [phase,
        distribution(round.units?.flatMap(task => {
          const elapsed = task.phaseDurationMs[phase];
          return elapsed === undefined ? [] : [elapsed];
        }) ?? []),
      ])),
      images: Object.fromEntries((["imageMs", "runtimeMs", "executorMs"] as const).map(phase => [phase,
        distribution(round.units?.flatMap(task => Object.values(task.imagePhaseDurationMs ?? {}).map(timing =>
          timing[phase])) ?? []),
      ])),
      cache: round.units.flatMap(task => Object.values(task.imagePhaseDurationMs ?? {}).flatMap(timing =>
        Object.entries(timing.cache ?? {}).map(([phase, source]) => ({ unitId: task.unitId, phase, source })))),
    } : {}),
  };
}

export function computeDuration(snapshot: ResultSnapshot) {
  const records = selectedRecords(snapshot);
  const latestRound = new Map<string, string>();
  for (const round of snapshot.run.preparationRounds ?? []) for (const unitId of round.unitIds) latestRound.set(unitId, round.id);
  const preparations = snapshot.run.preparationRounds?.flatMap(round => {
    const unitIds = round.unitIds.filter(unitId => latestRound.get(unitId) === round.id);
    if (!unitIds.length) return [];
    const tasks = round.units?.filter(task => latestRound.get(task.unitId) === round.id);
    return [{ ...round, unitIds, ...(tasks ? { units: tasks, status: tasks.every(task => task.status === "ready") ? "ready" as const : round.status } : {}) }];
  });
  function distributions(field: "phaseDurationMs" | "stageDurationMs") {
    const values = new Map<string, number[]>();
    for (const record of records)
      for (const [name, elapsed] of Object.entries(record[field] ?? {})) {
        const samples = values.get(name) ?? [];
        samples.push(elapsed);
        values.set(name, samples);
      }
    return Object.fromEntries([...values].map(([name, samples]) => [name, distribution(samples)]));
  }
  return {
    runWallTimeMs: snapshot.run.durationMs,
    ...(preparations ? {
      preparation: preparations.map(preparationMetrics),
    } : {}),
    units: distribution(records.map(record => record.durationMs)),
    ...(records.some(record => record.readiness) ? {
      readyQueue: distribution(records.flatMap(record => record.readiness ? [record.readiness.queueDurationMs] : [])),
      observedExecutionConcurrency: observedConcurrency(records),
    } : {}),
    phases: distributions("phaseDurationMs"),
    stages: distributions("stageDurationMs"),
  };
}

export class DurationMetrics implements Metrics {
  readonly name = "duration";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    return { value, files: [metricFile("efficiency", this.name, value, coverage(snapshot.records.length, snapshot.run.units.length),
      definition("duration", "ms", "distribution", "selected-results", snapshot.records.length, "lower"))] };
  }

  async calculate(snapshot: ResultSnapshot) {
    return computeDuration(snapshot);
  }
}
