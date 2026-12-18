import { coverage, definition, metricFile } from "./files.js";
import { evaluationPassed } from "../../core/results/evaluation-outcome.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { ResultSnapshot } from "../../core/contracts/result.js";
import { scoringRecords } from "./records.js";

export function computeSuccessRate(snapshot: ResultSnapshot) {
  const { records, selected, denominator: available, invalid } = scoringRecords(snapshot);
  const unmeasured = records.filter(record => evaluationPassed(record) === undefined).length;
  const denominator = available - unmeasured;
  if (snapshot.run.protocol.binaryAssessment === false || (unmeasured > 0 && denominator === 0))
    return { applicable: false, selected, denominator: null, invalid, passed: null, rate: null, verified: 0, pending: snapshot.pendingUnitIds.length };
  const passed = records.filter(record => evaluationPassed(record) === true).length;
  return {
    selected,
    denominator,
    invalid,
    passed,
    rate: denominator ? passed / denominator : null,
    verified: records.filter(record => typeof evaluationPassed(record) === "boolean").length,
    pending: snapshot.pendingUnitIds.length,
  };
}

export class SuccessRateMetrics implements Metrics {
  readonly name = "success-rate";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    const included = value.denominator ?? 0;
    const data = { ...value, included, failed: value.passed === null ? null : included - value.passed, value: value.rate };
    return { value, files: [metricFile("quality", this.name, data, value.applicable === false ? "not-applicable" : coverage(value.verified, value.selected),
      definition(this.name, "ratio", "ratio", "scoring-denominator", included, "higher"))] };
  }

  async calculate(snapshot: ResultSnapshot) {
    return computeSuccessRate(snapshot);
  }
}
