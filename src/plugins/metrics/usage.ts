import { meterValue } from "../../core/results/meters.js";
import { coverage, definition, metricFile } from "./files.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { ResultSnapshot, Usage } from "../../core/contracts/result.js";
import { selectedRecords } from "./records.js";

export function computeUsage(snapshot: ResultSnapshot) {
  const records = selectedRecords(snapshot);
  const sum = (field: keyof Usage) => {
    const known = records
      .map(record => meterValue(record.accounting, field))
      .filter((value): value is number => value !== null && value !== undefined);
    const total = known.reduce((sum, value) => sum + value, 0);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error(`Invalid ${field} sum`);
    return { total: known.length ? total : null, covered: known.length };
  };
  return {
    selected: snapshot.run.units.length,
    recorded: records.length,
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    totalTokens: sum("totalTokens"),
  };
}

export class UsageMetrics implements Metrics {
  readonly name = "usage";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    const keys = ["inputTokens", "outputTokens", "totalTokens"] as const;
    return { value, files: [metricFile("efficiency", "tokens", value, coverage(value.totalTokens.covered, value.selected),
      ...keys.map(key => definition(key, "token", "sum", "selected-results", value[key].covered)))] };
  }

  async calculate(snapshot: ResultSnapshot) {
    return computeUsage(snapshot);
  }
}
