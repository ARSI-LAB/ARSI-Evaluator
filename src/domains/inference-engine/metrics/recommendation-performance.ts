import { serviceMetricFiles } from "./files.js";
import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import { fingerprintConfig } from "../../../core/results/run-manifest.js";
import { recommendationFiles } from "./recommendation-files.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { expectPositiveInteger, expectPositiveNumber, expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { budgets, currentBudget, legacyBudget, parseBudgetVersion } from "../benchmarks/recommendation/budgets.js";
import { northStarLengths } from "../benchmarks/recommendation/config.js";
import { lockedPoint, pointCoordinates, savedPhase, summarizeSamples } from "../benchmarks/recommendation/evidence.js";
import { sglangDiagnostics } from "../benchmarks/recommendation/counters.js";
import { selectedRecords } from "../../../plugins/metrics/records.js";

// Reference budgets embedded in gr-a2 north_star_report.py, in milliseconds.
const graph910b1: Record<number, number> = { 128: 35.1, 512: 39.6, 1024: 47.6, 5120: 120.8, 10240: 253.1 };

type Baseline = { length: number; comparisonKey: string; p50Ms: number };
export function parseRecommendationMetrics(value: unknown): Baseline[] {
  const config = expectRecord(value, "recommendation-performance");
  rejectUnknown(config, ["eagerBaseline"], "recommendation-performance");
  if (config.eagerBaseline === undefined) return [];
  if (!Array.isArray(config.eagerBaseline)) throw new TypeError("eagerBaseline must be an array");
  const rows = config.eagerBaseline.map(item => {
    const row = expectRecord(item, "eagerBaseline[]");
    rejectUnknown(row, ["length", "comparisonKey", "p50Ms"], "eagerBaseline[]");
    if (typeof row.comparisonKey !== "string" || !/^[a-f0-9]{64}$/u.test(row.comparisonKey)) throw new TypeError("Invalid baseline comparisonKey");
    return { length: expectPositiveInteger(row.length, "baseline.length"), comparisonKey: row.comparisonKey, p50Ms: expectPositiveNumber(row.p50Ms, "baseline.p50Ms") };
  });
  if (new Set(rows.map(row => row.length + "/" + row.comparisonKey)).size !== rows.length) throw new TypeError("Duplicate baseline length and comparison key");
  return rows;
}

export class RecommendationPerformanceMetrics implements Metrics {
  readonly name = "recommendation-performance";
  constructor(private readonly baseline: Baseline[]) {}

  series(snapshot: ResultSnapshot, value: JsonValue) { return recommendationFiles(snapshot, value, "performance"); }

  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    return { value, files: serviceMetricFiles(this.series(snapshot, value)) };
  }

  async calculate(snapshot: ResultSnapshot) {
    const source = snapshot.run.source;
    if (source?.source !== "recommendation:local") return { applicable: false, points: [] };
    const meta = source.metadata;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new TypeError("Invalid recommendation source metadata");
    const vllm = meta.protocol === "vllm";
    const budget = budgets[parseBudgetVersion(meta.scenario === "north-star" ? meta.budgetVersion : currentBudget)];
    const records = new Map(selectedRecords(snapshot).map(item => [item.key.unitId, item]));
    const ids = snapshot.run.units.map(unit => unit.id).filter(id => !id.startsWith("profiling-L"));
    if (meta.measurementMode === "profiling" || !ids.length) return { applicable: false, points: [] };
    const points = ids.map(id => {
      const coordinates = pointCoordinates(id);
      const { length } = coordinates;
      const phase = savedPhase(records.get(id), "performance");
      const obs = phase.evidence;
      const workload = lockedPoint(source, length, coordinates.concurrency);
      const { requests, warmup, beamWidth, decodeSteps, concurrency, digests } = workload;
      if (obs !== null && (typeof obs !== "object" || Array.isArray(obs) ||
          fingerprintConfig(obs.workload ?? null) !== fingerprintConfig(workload))) throw new TypeError("Recommendation evidence differs from the source lock");
      const samples = obs ? summarizeSamples(obs, workload) : null;
      const invalidReasons = samples ? [...samples.invalidReasons] : ["缺少请求样本"];
      if (!vllm && meta.scenario === "north-star" && obs?.counters == null) invalidReasons.push("缺少服务端计数器快照");
      const valid = phase.valid && !!samples?.valid && (vllm || meta.scenario !== "north-star" || obs?.counters != null);
      const client = samples?.client ?? null;
      const diagnostics = obs?.counters != null ? sglangDiagnostics(obs.counters, client?.e2eMs.mean ?? null, obs.resetOk === true) : null;
      const fastpathForward = diagnostics?.fastpathForward ?? null;
      const stageMs = diagnostics?.stageMs ?? {};
      const comparisonKey = meta.comparison ? fingerprintConfig({ identity: meta.comparison, length, digests, requests, warmup,
        concurrency, beamWidth, decodeSteps, timing: "recommendation-http-e2e-v1" }) : null;
      const baseline = this.baseline.find(row => row.length === length && row.comparisonKey === comparisonKey) ?? this.baseline.find(row => row.length === length);
      const comparable = baseline !== undefined && baseline.comparisonKey === comparisonKey;
      const p50Ms = valid && samples ? samples.p50Ms : null;
      const referenceP50 = diagnostics ? client?.e2eMs.p50 : null;
      const eager = budget.eager[length], graph = graph910b1[length];
      const gateMs = budget[budget.gate][length];
      const historical = meta.scenario === "north-star" && eager && graph && gateMs !== undefined ? {
        gateMs, graph910b2Ms: budget.graph[length] ?? null, deltaGateMs: vllm || p50Ms == null ? null : p50Ms - gateMs,
        eagerMs: eager, deltaEagerMs: referenceP50 == null ? null : referenceP50 - eager,
        eagerRatio: referenceP50 == null ? null : referenceP50 / eager,
        graphMs: graph, graphRatio: referenceP50 == null ? null : referenceP50 / graph,
      } : null;
      return { unitId: id, length, concurrency, ...(vllm && { httpMaxTokens: decodeSteps + 2, resultWidth: 1, constraintTable: meta.constraintTable ?? null }), engine: obs?.engine ?? null, valid, requests, warmup, resetOk: obs?.resetOk ?? null, client, diagnostics, historical, invalidReasons,
        successfulRequests: samples?.successfulRequests ?? 0, prompts: samples?.prompts ?? 0, p50Ms,
        stageMs, fastpathStatus: diagnostics?.fastpathStatus ?? "unverified", fastpathForward, decodeForward: diagnostics?.decodeForward ?? null, fastpathRatio: diagnostics?.fastpathRatio ?? null,
        comparisonKey, baselineStatus: baseline ? comparable ? "matched" : "mismatch" : "missing",
        baselineMs: comparable ? baseline.p50Ms : null, deltaMs: comparable && p50Ms !== null ? p50Ms - baseline.p50Ms : null };
    });
    const standard = meta.scenario === "north-star";
    const complete = standard ? northStarLengths.every(length => points.some(point => point.length === length && point.valid)) : points.every(point => point.valid);
    const gatePoints = standard ? points.filter(point => point.length === 128) : points;
    const fast = meta.tag !== "fast" ? "not-requested" : gatePoints.some(point => point.fastpathStatus === "hit") ? "hit" :
      gatePoints.length && gatePoints.every(point => point.fastpathStatus === "miss") ? "miss" : "unverified";
    const delta = points.find(point => point.length === 128)?.deltaMs;
    const comparableRun = meta.scenario === "north-star" && complete && (fast === "not-requested" || fast === "hit");
    if (fast === "miss" || fast === "unverified") for (const point of points) point.deltaMs = null;
    const passedLengths = points.filter(point => point.valid && point.historical?.deltaGateMs != null && point.historical.deltaGateMs <= 0).map(point => point.length);
    const northStar = standard ? { budgetVersion: budget.version, gate: budget.gate, budgetTiming: budget.timing, measurementTiming: "recommendation-http-e2e-v1", valid: comparableRun, missingLengths: northStarLengths.filter(length =>
      !points.some(point => point.length === length && (vllm ? point.valid : point.diagnostics !== null))),
      historicalEagerProfile: budget.version === legacyBudget ? { length: 10240, stageUs: 180178, opTotalUs: 159035, freeUs: 21144, kernels: 1665 } : null,
      l128: !comparableRun ? "invalid" : vllm ? "unassessed" : passedLengths.includes(128) ? "pass" : "fail",
      overall: !comparableRun ? "invalid" : vllm ? "unassessed" : passedLengths.length === northStarLengths.length ? "pass" : "fail",
      passedLengths } : null;
    return { applicable: true, protocol: vllm ? "vllm" : "sglang", dataMode: meta.generatedManifestSha256 ? "generated" : "files", sourceRevision: source.revision,
      generatedManifestSha256: meta.generatedManifestSha256 ?? null, northStar, scenario: String(meta.scenario), tag: String(meta.tag), complete, fast,
      l128: comparableRun && delta != null ? delta <= 0 ? "pass" : "fail" : "unassessed", points };
  }
}
