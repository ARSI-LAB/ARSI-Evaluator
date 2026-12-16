import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import type { JsonValue } from "../../../core/contracts/task.js";
import { pointCoordinates, savedPhase } from "../benchmarks/recommendation/evidence.js";
import { measurementDirectory } from "../../../core/artifacts/artifacts.js";
import { selectedRecords } from "../../../plugins/metrics/records.js";
import { recommendationFiles } from "./recommendation-files.js";

export class RecommendationProfilingMetrics implements Metrics {
  readonly name = "recommendation-profiling";
  measurementFiles(snapshot: ResultSnapshot, value: JsonValue) { return recommendationFiles(snapshot, value, "profiling"); }

  async compute(snapshot: ResultSnapshot) {
    const meta = snapshot.run.source?.metadata;
    if (!meta || typeof meta !== "object" || Array.isArray(meta) || !["all", "profiling"].includes(String(meta.measurementMode)))
      return { applicable: false, points: [] };
    const records = new Map(selectedRecords(snapshot).map(record => [record.key.taskId, record]));
    const points = snapshot.run.taskIds.map(taskId => {
      const record = records.get(taskId);
      const phase = savedPhase(record, "profiling");
      const profile = phase.evidence?.profile;
      const { length, concurrency } = pointCoordinates(taskId);
      const valid = phase.valid && !!profile && typeof profile === "object" && !Array.isArray(profile) && profile.status === "measured";
      return { taskId, length, concurrency: concurrency ?? 1, valid, profile: profile ?? null,
        attempt: measurementDirectory(snapshot.run.resultLayout?.points[taskId]),
        errors: record?.errors.map(error => error.message) ?? [] };
    });
    return { applicable: true, complete: points.length > 0 && points.every(p => p.valid), points };
  }
}
