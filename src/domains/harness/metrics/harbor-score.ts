import { isManualRetryEligible, isVerificationIncident } from "../../../core/recovery/manual-retry.js";
import { coverage, definition, metricFile } from "../../../plugins/metrics/files.js";
import { harnessResult } from "../result.js";
import type { Metrics } from "../../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../../core/contracts/result.js";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";
import { scoringRecords } from "../../../plugins/metrics/records.js";

export function parseHarborScoreConfig(value: unknown): { dimensions: string[] } {
  const config = expectRecord(value, "harbor-score");
  rejectUnknown(config, ["dimensions"], "harbor-score");
  const dimensions = config.dimensions ?? [];
  if (!Array.isArray(dimensions) || dimensions.some(value => typeof value !== "string" || !value)) throw new TypeError("Invalid reward dimensions");
  return { dimensions: dimensions as string[] };
}
function verificationSummary(snapshot: ResultSnapshot) {
  let rawZeros = 0;
  let reviewedFailures = 0;
  let infrastructure = 0;
  const reviewUnitIds: string[] = [];
  const retryByCause: Record<string, string[]> = {};
  for (const record of snapshot.records) {
    const details = harnessResult(record)?.verdict?.details;
    if (details && typeof details === "object" && !Array.isArray(details)) {
      const { evidence, rewards, primary } = details;
      if (rewards && typeof rewards === "object" && !Array.isArray(rewards) &&
        rewards[typeof primary === "string" ? primary : "reward"] === 0) rawZeros++;
      if (evidence && typeof evidence === "object" && !Array.isArray(evidence)) {
        if (evidence.validity === "review") reviewUnitIds.push(record.key.unitId);
        if (evidence.validity === "verified" && record.assessment.status === "valid" &&
            record.assessment.passed === false) reviewedFailures++;
      }
    }
    const causes = new Set(record.errors.map(e => e.code).filter(isVerificationIncident));
    if (causes.size) infrastructure++;
    if (isManualRetryEligible(record, true))
      for (const code of causes) (retryByCause[code] ??= []).push(record.key.unitId);
  }
  return { rawZeros, verifiedFailures: reviewedFailures, infrastructure, reviewUnitIds, retryByCause };
}

export class HarborScoreMetrics implements Metrics {
  readonly name = "harbor-score";
  constructor(private readonly config: { dimensions: string[] }) {}
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    return { value, files: [metricFile("quality", this.name, value, value.applicable === false ? "not-applicable" : coverage(value.verified, value.selected),
      definition("meanReward", "score", "mean", "scoring-denominator", value.denominator, "higher"))] };
  }

  async calculate(snapshot: ResultSnapshot) {
    const { records, selected, denominator, invalid } = scoringRecords(snapshot);
    if (snapshot.run.protocol.resultSchema !== "harness.result")
      return { applicable: false, selected, denominator: null, invalid: 0, verified: 0, passed: null,
        meanReward: null, dimensions: Object.fromEntries(this.config.dimensions.map(key => [key, null])) };
    const verified = records.flatMap(record => harnessResult(record)?.verdict ?? []);
    const scores = verified.flatMap(verdict => verdict.score === undefined ? [] : [verdict.score]);
    const complete = verified.every(record => record.score !== undefined);
    const dimensions = Object.fromEntries(this.config.dimensions.map(key => {
      const values = verified.flatMap(record => {
        const details = record.details;
        const rewards = details && typeof details === "object" && !Array.isArray(details) ? details.rewards : undefined;
        const value = rewards && typeof rewards === "object" && !Array.isArray(rewards) ? rewards[key] : undefined;
        return typeof value === "number" && Number.isFinite(value) ? [value] : [];
      });
      return [key, values.length && denominator && values.length === verified.length
        ? values.reduce((a, b) => a + b, 0) / denominator : null];
    }));
    return { selected, denominator, invalid, verification: verificationSummary(snapshot), verified: verified.length, passed: verified.filter(record => record.passed).length,
      meanReward: denominator && complete ? scores.reduce((a, b) => a + b, 0) / denominator : null, dimensions };
  }
}
