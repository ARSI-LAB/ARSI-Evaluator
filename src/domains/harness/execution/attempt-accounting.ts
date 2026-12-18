import { readAtif } from "../../../core/artifacts/read-atif.js";
import type { AttemptRecord, Usage } from "../../../core/contracts/result.js";
import type { SolveResult } from "../contracts/result.js";

/** Sum only persisted provider usage, never infer server consumption from request duration. */
export async function collectAttemptAccounting(
  root: string, record: Pick<AttemptRecord, "key"> & { solve: Pick<SolveResult, "usage" | "observations"> | null },
): Promise<{ usage: Usage; cost: number | null; currency: string | null; complete: boolean }> {
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  let cost: number | null = null;
  try {
    const trajectory = await readAtif(root, record.key, "agent/trajectory.json");
    if (trajectory) {
      const totals = trajectory.final_metrics;
      const sums: Record<string, number> = {};
      for (const step of trajectory.steps) {
        const metrics = step.metrics;
        if (!metrics || !(metrics.prompt_tokens || metrics.completion_tokens)) continue;
        for (const [name, value] of Object.entries(metrics)) sums[name] = (sums[name] ?? 0) + value;
      }
      const knownMax = (a?: number, b?: number) => a === undefined && b === undefined ? null : Math.max(a ?? 0, b ?? 0);
      usage.inputTokens = knownMax(sums.prompt_tokens, totals.total_prompt_tokens);
      usage.outputTokens = knownMax(sums.completion_tokens, totals.total_completion_tokens);
      usage.totalTokens = knownMax(totals.extra?.total_tokens, usage.inputTokens !== null && usage.outputTokens !== null ? usage.inputTokens + usage.outputTokens : undefined);
      cost = knownMax(sums.cost_usd, totals.total_cost_usd);
    }
  } catch { /* Unusable ATIF evidence leaves the solver totals as the only source. */ }
  // Solvers without detailed trajectories may only report their final totals.
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const value = record.solve?.usage[key];
    if (value !== null && value !== undefined) usage[key] = Math.max(usage[key] ?? 0, value);
  }
  const observations = record.solve?.observations;
  const incomplete = observations && typeof observations === "object" && !Array.isArray(observations) && observations.incomplete === true;
  return { usage, cost, currency: cost === null ? null : "USD", complete: record.solve !== null && !incomplete };
}
