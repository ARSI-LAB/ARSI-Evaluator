import { readUsageCheckpoint } from "../../../runtimes/shared/model-usage.js";
import { readAtif, recoveredUsage } from "../../../core/artifacts/read-atif.js";
import type { AttemptRecord, Usage, Warning } from "../../../core/contracts/result.js";
import type { AttemptStepResult, SolveResult } from "../contracts/result.js";

/** Sum only persisted provider usage, never infer server consumption from request duration. */
export async function collectAttemptAccounting(
  root: string, record: Pick<AttemptRecord, "key"> & { steps?: AttemptStepResult[]; solve: Pick<SolveResult, "usage" | "observations"> | null },
  warn?: (warning: Warning) => void,
): Promise<{ usage: Usage; cost: number | null; currency: string | null; complete: boolean }> {
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  let cost: number | null = null;
  let authoritative = false;
  let recovered: Usage | undefined;
  let regressions = 0;
  try {
    const trajectory = await readAtif(root, record.key, "agent/trajectory.json");
    if (trajectory) {
      const totals = trajectory.final_metrics;
      recovered = recoveredUsage(totals);
      const sums: Record<string, number> = {};
      let previous = -Infinity;
      for (const step of trajectory.steps) {
        const timestamp = Date.parse(step.timestamp);
        if (timestamp < previous) regressions++;
        previous = timestamp;
        const metrics = step.metrics;
        if (!metrics || !(metrics.prompt_tokens || metrics.completion_tokens)) continue;
        for (const [name, value] of Object.entries(metrics)) sums[name] = (sums[name] ?? 0) + value;
      }
      const knownMax = (a?: number, b?: number) => a === undefined && b === undefined ? null : Math.max(a ?? 0, b ?? 0);
      // Native snapshots can repeat one provider message in multiple ATIF
      // steps. An explicitly reconciled total supersedes the token step sum.
      authoritative = totals.extra?.authoritative === true;
      usage.inputTokens = knownMax(authoritative ? undefined : sums.prompt_tokens, totals.total_prompt_tokens);
      usage.outputTokens = knownMax(authoritative ? undefined : sums.completion_tokens, totals.total_completion_tokens);
      usage.totalTokens = knownMax(totals.extra?.total_tokens, usage.inputTokens !== null && usage.outputTokens !== null ? usage.inputTokens + usage.outputTokens : undefined);
      // An authoritative solve may lack prices for some steps. A known
      // subset of message costs cannot supply a price for the whole solve.
      cost = knownMax(authoritative || record.steps?.length ? undefined : sums.cost_usd, totals.total_cost_usd);
    }
  } catch { /* Unusable ATIF evidence leaves the solver totals as the only source. */ }
  if (regressions) warn?.({ phase: "collect", code: "TRAJECTORY_TIMESTAMP_REGRESSION",
    message: `ATIF 中有 ${regressions} 处相邻步骤的时间戳回退。请按 step_id 顺序回放，耗时以记录的阶段计时为准。` });
  if (record.solve?.usage.costUsd != null) cost = record.solve.usage.costUsd;
  // A request ledger includes calls also represented by ATIF messages. Some
  // runtimes repeat assistant snapshots, so even max(step sum, ledger) overcounts.
  const observations = record.solve?.observations;
  const metadata = observations && typeof observations === "object" && !Array.isArray(observations) ? observations : {};
  const accounting = metadata.tokenAccounting;
  const incomplete = metadata.incomplete === true;
  if (record.solve && accounting && typeof accounting === "object" && !Array.isArray(accounting)
    && typeof accounting.complete === "boolean") {
    return { usage: record.solve.usage, cost, currency: cost === null ? null : "USD", complete: accounting.complete && !incomplete };
  }
  // Recover counters when the runtime did not deliver a final ledger.
  // A combined trajectory already includes its step-local checkpoints.
  if (!record.steps?.length && (!record.solve || incomplete)) {
    // The CLI already reconciled the final control record, checkpoint and
    // native evidence after the process stopped. Use that same ledger here.
    if (recovered) return { usage: recovered, cost: recovered.costUsd ?? null,
      currency: recovered.costUsd == null ? null : "USD", complete: false };
    const checkpoint = await readUsageCheckpoint(root);
    if (checkpoint && (checkpoint.requests === checkpoint.reported || !authoritative ||
        (checkpoint.usage.totalTokens ?? 0) >= (usage.totalTokens ?? 0))) {
      return { usage: checkpoint.usage, cost, currency: cost === null ? null : "USD", complete: false };
    }
  }
  // Solvers without detailed trajectories may only report their final totals.
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const value = record.solve?.usage[key];
    if (value !== null && value !== undefined) usage[key] = Math.max(usage[key] ?? 0, value);
  }
  if (record.solve && record.solve.usage.inputTokens === usage.inputTokens &&
      record.solve.usage.outputTokens === usage.outputTokens && record.solve.usage.totalTokens === usage.totalTokens)
    Object.assign(usage, record.solve.usage);
  return { usage, cost, currency: cost === null ? null : "USD", complete: record.solve !== null && !incomplete };
}
