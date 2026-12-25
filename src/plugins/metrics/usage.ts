import { baseTokens, sumModels, tokenDetails } from "../../core/results/usage.js";
import { definition, metricFile } from "./files.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { AttemptRecord, ResultSnapshot } from "../../core/contracts/result.js";
import { selectedRecords } from "./records.js";

export function summarizeUsage(records: readonly AttemptRecord[], selected: number) {
  const meter = (record: AttemptRecord, id: string, unit = "token") =>
    record.accounting?.observations.find(m => m.id === id && m.source === "executor" && m.unit === unit && !m.stage);
  const sum = (field: string, unit = "token") => {
    let total = 0, covered = 0, partialAttempts = 0;
    for (const record of records) {
      const m = meter(record, field, unit);
      if (m?.value == null) continue;
      total += m.value;
      covered++;
      if (!m.complete || !record.accounting?.complete) partialAttempts++;
    }
    if (!Number.isFinite(total) || (unit === "token" && !Number.isSafeInteger(total)) || total < 0)
      throw new Error(`Invalid ${field} sum`);
    return { total: covered ? total : null, covered, partialAttempts };
  };
  const complete = records.filter(record => record.accounting?.complete && baseTokens.every(key => {
    const m = meter(record, key);
    return m?.complete && m.value != null;
  })).length;
  const inputTokens = sum("inputTokens");
  const cacheReadTokens = sum("cacheReadTokens");
  // Never subtract unmatched populations, even if the coverage counts coincide.
  const paired = records.every(record => {
    const input = meter(record, "inputTokens")?.value;
    const cached = meter(record, "cacheReadTokens")?.value;
    return input == null ? cached == null : cached != null && cached <= input;
  });
  const input = inputTokens.total, cached = cacheReadTokens.total;
  const totalTokens = sum("totalTokens");
  const modelUsage = sumModels(records.flatMap(record => record.accounting ?? []));
  const attributed = Object.values(modelUsage ?? {}).reduce((sum, row) => sum + (row.totalTokens ?? 0), 0);
  return {
    unattributedTokens: totalTokens.total == null || attributed > totalTokens.total ? null : totalTokens.total - attributed,
    selected, recorded: records.length, incompleteRecords: selected - complete, inputTokens, outputTokens: sum("outputTokens"), totalTokens,
    cacheReadTokens, cacheWriteTokens: sum("cacheWriteTokens"), reasoningTokens: sum("reasoningTokens"),
    costUsd: sum("cost", "USD"), ...(modelUsage && { modelUsage }),
    uncachedInputTokens: paired && input != null && cached != null ? input - cached : null,
    cacheHitRate: paired && input && cached != null ? cached / input : null,
    tokenAccountingCompleteness: selected ? complete / selected : null,
  };
}

export function computeUsage(snapshot: ResultSnapshot) {
  return summarizeUsage(selectedRecords(snapshot), snapshot.run.units.length);
}

export class UsageMetrics implements Metrics {
  readonly name = "usage";
  async compute(snapshot: ResultSnapshot) {
    const value = await this.calculate(snapshot);
    const keys = [...baseTokens, ...tokenDetails] as const;
    const status = !baseTokens.some(key => value[key].covered) ? "unavailable" :
      value.tokenAccountingCompleteness === 1 ? "complete" : "partial";
    return { value, files: [metricFile("efficiency", "tokens", value, status,
      ...keys.map(key => definition(key, "token", "sum", "selected-results", value[key].covered)),
      definition("unattributedTokens", "token", "difference", "selected-results", value.totalTokens.covered),
      definition("costUsd", "USD", "sum", "selected-results", value.costUsd.covered),
      definition("uncachedInputTokens", "token", "difference", "selected-results", value.uncachedInputTokens == null ? 0 : value.inputTokens.covered),
      definition("cacheHitRate", "ratio", "ratio", "selected-results", value.cacheHitRate == null ? 0 : value.inputTokens.covered),
      definition("tokenAccountingCompleteness", "ratio", "ratio", "selected-results", value.selected))] };
  }
  async calculate(snapshot: ResultSnapshot) {
    return computeUsage(snapshot);
  }
}
