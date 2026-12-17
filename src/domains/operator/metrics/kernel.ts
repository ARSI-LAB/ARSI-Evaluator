import { coverage, definition, metricFile } from "../../../plugins/metrics/files.js";
import { operatorResult } from "../benchmarks/protocol.js";
import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import { isEvaluationComplete } from "../../../core/results/evaluation-outcome.js";
import { resultDirectory } from "../../../core/artifacts/artifacts.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { assertKernelProfileOutputPolicy } from "../benchmarks/kernel/result.js";
import { selectedRecords } from "../../../plugins/metrics/records.js";

function object(value: JsonValue | undefined): Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function evidenceFiles(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((path): path is string => typeof path === "string" &&
    !path.includes("\\") && !/[\u0000-\u001f]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..")) : [];
}

function summarizeL2(value: JsonValue | undefined) {
  if (value === undefined || value === null) return null;
  const analysis = object(value);
  const strings = (value: JsonValue | undefined) => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string") : [];
  const evidence = strings(analysis.evidence);
  return { optimization: typeof analysis.l2_cache_optimization === "boolean" ? analysis.l2_cache_optimization : null,
    conclusion: typeof analysis.conclusion === "string" ? analysis.conclusion : "",
    evidence: evidence.slice(0, 3), evidenceCount: evidence.length };
}

/** 多 block 与重复采样仅展示范围；不假定各行可直接求平均。 */
function summarizeProfiling(value: JsonValue | undefined) {
  if (value === undefined || value === null) return null;
  const profile = object(value);
  assertKernelProfileOutputPolicy(profile);
  const kernels = Array.isArray(profile.kernels) ? profile.kernels.map(value => {
    const kernel = object(value), blocks = object(kernel.metrics);
    const metadata = object(kernel.metadata);
    const samples = Object.values(blocks).map(object);
    const names = [...new Set(samples.flatMap(sample => Object.keys(sample)))].filter(name =>
      samples.some(sample => typeof sample[name] === "number" || sample[name] === null ||
        typeof sample[name] === "string")).sort();
    const values = Object.fromEntries(names.map(name => {
      const finite = samples.flatMap(sample => typeof sample[name] === "number" && Number.isFinite(sample[name]) ? [sample[name]] : []);
      const textValues = [...new Set(samples.flatMap(sample => typeof sample[name] === "string" ? [sample[name]] : []))];
      return [name, { minimum: finite.length ? Math.min(...finite) : null,
        maximum: finite.length ? Math.max(...finite) : null, available: finite.length, total: samples.length,
        ...(textValues.length ? { textValues } : {}) }];
    }));
    return { name: typeof kernel.name === "string" ? kernel.name : "unknown",
      metricUnits: object(object(profile.metadata).metricUnits),
      blockCount: Object.keys(blocks).length, sampleCount: samples.length, values,
      outputPolicy: typeof metadata.outputPolicy === "string" ? metadata.outputPolicy : null,
      upstreamCommit: typeof metadata.upstreamCommit === "string" ? metadata.upstreamCommit : null,
      selectedBlockId: Object.keys(blocks).length === 1 ? Object.keys(blocks)[0] ?? null : null,
      l2CacheAnalysis: summarizeL2(samples.find(sample => sample.l2_cache_analysis !== undefined)?.l2_cache_analysis),
      artifacts: evidenceFiles(kernel.artifacts) };
  }) : [];
  return { status: profile.status === "completed" ? "completed" : "failed",
    error: typeof profile.error === "string" ? profile.error : "Invalid profiling summary",
    kernels, artifacts: evidenceFiles(profile.artifacts) };
}

/** 只汇总正确且有完整测量的候选，覆盖率以全部所选任务为分母。 */
export class KernelMetrics implements Metrics {
  readonly name = "kernel";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    const { selected, valid, invalid, pending, rows, passed, measured, faster, passRateValid, passCoverage,
      geometricMeanSpeedup, fasterCoverage, profilingRequested, profiled, profilingErrors, profilingUncollected, profilingCoverage } = value;
    const counts = { selected, valid, invalid, pending };
    const samples = rows.filter(r => r.speedup !== null).length;
    const files = [
      metricFile("correctness", "precision", { ...counts, passed, passRateValid, passCoverage,
        rows: rows.map(({unitId, passed, valid}) => ({ unitId, passed, valid })) },
        rows.some(r => r.passed !== null) ? coverage(valid, selected) : "not-applicable",
        definition("passRateValid", "ratio", "ratio", "valid-units", valid, "higher")),
      metricFile("performance", "latency", { ...counts, passed, measured, rows: rows.map(({profiling, ...row}) => row) },
        coverage(measured, selected), definition("candidateMs", "ms", "per-unit", "timed-units", measured, "lower")),
      metricFile("performance", "speedup", { ...counts, faster, fasterCoverage, geometricMeanSpeedup,
        rows: rows.map(({unitId, speedup}) => ({ unitId, speedup })) },
        coverage(samples, selected), definition("speedup", "ratio", "geometric-mean", "correct-timed-units", samples, "higher")),
      metricFile("execution", "profiling", { selected, profilingRequested, profiled, profilingErrors, profilingUncollected,
        profilingCoverage, rows: rows.map(({ unitId, profiling, evidencePath }) => ({ unitId, profiling, evidencePath })) },
        profilingRequested ? coverage(profiled, profilingRequested) : "disabled",
        definition("profilingCoverage", "ratio", "ratio", "selected-units", selected)),
    ];
    for (const group of ["hbm", "pmu", "cache"]) {
      const data = rows.flatMap(row => row.profiling?.kernels.flatMap(kernel => {
        const values = Object.fromEntries(Object.entries(kernel.values).filter(([name]) =>
          (group === "cache" ? /cache|(?:^|_)l2(?:_|$)/iu : group === "hbm" ? /hbm/iu : /pmu/iu).test(name)));
        return Object.keys(values).length ? [{ unitId: row.unitId, kernel: kernel.name, values, units: kernel.metricUnits, evidencePath: row.evidencePath }] : [];
      }) ?? []);
      if (data.length) {
        const ids = new Set(data.flatMap(item => Object.keys(item.values)));
        const definitions = [...ids].map(id => {
          const units = new Set(data.map(item => item.units[id]).filter(unit => typeof unit === "string" && unit));
          const unit = units.size === 1 ? [...units][0] : null;
          return definition(id, typeof unit === "string" ? unit : "unknown", "range", "numeric-counter-samples",
            data.reduce((sum, item) => sum + (item.values[id]?.available ?? 0), 0));
        });
        files.push(metricFile("hardware", group, data,
          coverage(new Set(data.map(item => item.unitId)).size, profilingRequested), ...definitions));
      }
    }
    return { value, files };
  }

  async calculate(snapshot: ResultSnapshot) {
    const records = selectedRecords(snapshot);
    const rows = records.map(record => {
      const verdict = operatorResult(record);
      const details = verdict?.details;
      const d = details && typeof details === "object" && !Array.isArray(details) ? details : {};
      const fullCall = d.protocol === "kernel-full-call/v1";
      const duration = fullCall ? object(d.fullCall).meanMs : d.candidateMs;
      const valid = isEvaluationComplete(record) && (d.protocol === "kernel-v1" || d.protocol === "kernel-bench/v1" || fullCall);
      const timingOnly = d.protocol === "kernel-bench/v1";
      const speedup = valid && verdict?.passed === true && typeof d.speedup === "number" && Number.isFinite(d.speedup) && d.speedup > 0 ? d.speedup : null;
      const profiling = summarizeProfiling(d.profiling);
      const safeAttempt = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(record.key.attemptId) && !record.key.attemptId.endsWith(".");
      return { unitId: record.key.unitId, operation: d.operation ?? null, timingScope: d.timingScope ?? null, valid,
        passed: verdict?.passed == null ? null : valid && verdict?.passed === true,
        referenceKind: d.referenceKind ?? null, status: d.status ?? record.executionStatus,
        referenceMs: speedup === null ? null : d.referenceMs ?? null,
        candidateMs: valid && (timingOnly || (fullCall && verdict?.passed) || speedup !== null) && typeof duration === "number" &&
          Number.isFinite(duration) && duration > 0 ? duration : null, speedup,
        profilingRequested: d.profilingRequested === true || profiling !== null, profiling,
        evidencePath: safeAttempt ? resultDirectory(snapshot.run, record.key) : null };
    });
    const binary = rows.some(row => row.passed !== null);
    const valid = rows.filter(r => r.valid).length, passed = rows.filter(r => r.passed).length;
    const speedups = rows.flatMap(r => r.speedup === null ? [] : [r.speedup]);
    const selected = snapshot.run.units.length, faster = speedups.filter(s => s > 1).length;
    const profilingRequested = rows.filter(row => row.profilingRequested).length;
    const profiled = rows.filter(row => row.profiling?.status === "completed").length;
    const profilingErrors = rows.filter(row => row.profiling?.status === "failed").length;
    return { selected, valid, invalid: rows.length - valid, pending: selected - rows.length, passed, measured: rows.filter(row => row.candidateMs !== null).length, faster,
      passRateValid: !binary || !valid ? null : passed / valid,
      passCoverage: !binary || !selected ? null : passed / selected,
      fasterCoverage: !binary || !selected ? null : faster / selected,
      geometricMeanSpeedup: speedups.length ? Math.exp(speedups.reduce((sum, s) => sum + Math.log(s), 0) / speedups.length) : null,
      profilingRequested, profiled, profilingErrors, profilingUncollected: profilingRequested - profiled - profilingErrors,
      profilingCoverage: selected ? profiled / selected : null,
      rows };
  }
}
