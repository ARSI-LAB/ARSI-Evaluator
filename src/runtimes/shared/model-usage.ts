import { validUsage } from "../../core/results/usage.js";
import type { Usage } from "../../core/contracts/result.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";

export type UsageSnapshot = {
  requests: number;
  reported: number;
  provisional?: number;
  usage: Partial<Usage>;
};

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function usageSnapshot(value: unknown): UsageSnapshot | undefined {
  if (!value || typeof value !== "object" || !("requests" in value) || !("reported" in value) || !("usage" in value)) return;
  const { requests, reported, usage } = value;
  if (!counter(requests) || !counter(reported) || reported > requests || !usage || typeof usage !== "object") return;
  const provisional = "provisional" in value ? value.provisional : 0;
  if (!counter(provisional) || reported + provisional > requests) return;
  if (!reported && !provisional) return { requests, reported, usage: {} };
  if (!("inputTokens" in usage) || !("outputTokens" in usage)) return;
  const { inputTokens, outputTokens } = usage;
  if (!counter(inputTokens) || !counter(outputTokens) || !counter(inputTokens + outputTokens)) return;
  const base = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  const detailed = { ...usage, ...base };
  return { requests, reported, ...(provisional && { provisional }), usage: validUsage(detailed) ? detailed : base };
}

/** A complete request ledger supersedes native totals. Partial sources overlap,
 * so keep one coherent lower bound, never the sum or independent field maxima. */
export function withModelUsage(
  result: SolveResult, snapshot: UsageSnapshot | undefined, source = "model-relay",
): SolveResult {
  const { requests = 0, reported = 0, usage = {} } = snapshot ?? {};
  const complete = requests > 0 && requests === reported;
  const native = result.observations;
  const observations = native && typeof native === "object" && !Array.isArray(native) ? native : {};
  if (!requests && observations.tokenAccounting) return result;
  const measured = complete || (usage.totalTokens ?? -1) > (result.usage.totalTokens ?? -1);
  return {
    ...result,
    usage: measured ? {
      ...usage,
      inputTokens: usage.inputTokens ?? null,
      outputTokens: usage.outputTokens ?? null,
      totalTokens: usage.totalTokens ?? null,
    } : result.usage,
    observations: { ...observations, tokenAccounting: {
      source: measured ? source : "native", complete, requests, reported,
      ...(snapshot?.provisional && { provisional: snapshot.provisional }),
    } },
  };
}

export function pythonUsage(stderr: string): UsageSnapshot | undefined {
  const marker = "EVALUATOR_MODEL_USAGE ";
  const line = stderr.split("\n").findLast(value => value.startsWith(marker));
  if (!line) return;
  try { return usageSnapshot(JSON.parse(line.slice(marker.length))); }
  catch { return; } // A bounded stderr tail may contain a truncated record.
}

/** Read small control lines independently of the diagnostic log's byte limit.
 * Discard oversized lines in full, never interpreting their suffix as a marker. */
export async function* observePythonUsage(
  stream: AsyncIterable<Uint8Array>, accept: (snapshot: UsageSnapshot) => void,
): AsyncIterable<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = "";
  let oversized = false;
  function line() {
    const snapshot = !oversized && pythonUsage(pending);
    if (snapshot) accept(snapshot);
    pending = "";
    oversized = false;
  }
  for await (const chunk of stream) {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    for (const [index, part] of parts.entries()) {
      if (index) line();
      if (pending.length + part.length > 65536) oversized = true;
      if (!oversized) pending += part;
    }
    yield chunk;
  }
  pending += decoder.decode();
  line();
}
