import { serviceMetricFiles } from "./files.js";
import { resultDirectory } from "../../../core/artifacts/artifacts.js";
import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { pointCoordinates, savedPhase } from "../benchmarks/recommendation/evidence.js";

import { selectedRecords } from "../../../plugins/metrics/records.js";
import { recommendationFiles } from "./recommendation-files.js";

export class RecommendationProfilingMetrics implements Metrics {
  readonly name = "recommendation-profiling";
  series(snapshot: ResultSnapshot, value: JsonValue) { return recommendationFiles(snapshot, value, "profiling"); }

  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    return { value, files: serviceMetricFiles(this.series(snapshot, value)) };
  }

  async calculate(snapshot: ResultSnapshot) {
    const meta = snapshot.run.source?.metadata;
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || !["all", "profiling"].includes(String(meta.measurementMode)))
      return { applicable: false, points: [] };
    const records = new Map(selectedRecords(snapshot).map(record => [record.key.unitId, record]));
    const points = snapshot.run.units.map(unit => unit.id).map(unitId => {
      const record = records.get(unitId);
      const phase = savedPhase(record, "profiling");
      const profile = phase.evidence?.profile;
      const { length, concurrency } = pointCoordinates(unitId);
      const valid = phase.valid && !!profile && typeof profile === "object" && !Array.isArray(profile) && profile.status === "measured";
      return { unitId, length, concurrency: concurrency ?? 1, valid, profile: profile ?? null,
        attempt: record ? resultDirectory(snapshot.run, record.key) : null,
        errors: record?.errors.map(error => error.message) ?? [] };
    });
    return { applicable: true, complete: points.length > 0 && points.every(p => p.valid), points };
  }
}
