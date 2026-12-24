import { readFile, stat } from "node:fs/promises";
import { checkedPath } from "../../../core/artifacts/artifacts.js";
import { usageSnapshot } from "../../../runtimes/shared/model-usage.js";
import { readAtif } from "../../../core/artifacts/read-atif.js";
import type { AttemptRecord, Usage } from "../../../core/contracts/result.js";
import type { AttemptStepResult, SolveResult } from "../contracts/result.js";

async function interruptedUsage(root: string): Promise<{ usage: Usage; complete: boolean } | undefined> {
  try {
    const path = await checkedPath(root, "agent/model-usage.json");
    const info = await stat(path);
    if (!info.isFile() || info.size > 4096) return;
    const snapshot = usageSnapshot(JSON.parse(await readFile(path, "utf8")));
    if (snapshot?.reported || snapshot?.provisional) {
      const { inputTokens, outputTokens, totalTokens } = snapshot.usage;
      if (inputTokens !== undefined && outputTokens !== undefined && totalTokens !== undefined)
        return { usage: { ...snapshot.usage, inputTokens, outputTokens, totalTokens }, complete: snapshot.requests === snapshot.reported };
    }
  } catch { /* Optional checkpoint may be absent or invalid. Keep ATIF evidence. */ }
}

/** Sum only persisted provider usage, never infer server consumption from request duration. */
export async function collectAttemptAccounting(
  root: string, record: Pick<AttemptRecord, "key"> & { steps?: AttemptStepResult[]; solve: Pick<SolveResult, "usage" | "observations"> | null },
): Promise<{ usage: Usage; cost: number | null; currency: string | null; complete: boolean }> {
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  let cost: number | null = null;
  let authoritative = false;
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
  // Scoring a timed-out workspace supplies an empty, incomplete solve.
  // A combined trajectory already includes its step-local checkpoints.
  if (!record.steps?.length && (!record.solve || incomplete)) {
    const checkpoint = await interruptedUsage(root);
    if (checkpoint && (checkpoint.complete || !authoritative ||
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
