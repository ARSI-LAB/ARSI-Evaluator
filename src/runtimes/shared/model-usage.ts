import { readFile, stat } from "node:fs/promises";
import { checkedPath } from "../../core/artifacts/artifacts.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { PhaseTimeoutError } from "../../core/policies/phase-timeout.js";
import { tokenDetails, usageDetails, validUsage } from "../../core/results/usage.js";
import type { Usage } from "../../core/contracts/result.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";

// Failed attempts can carry billable usage, but never a candidate answer.
function incompleteSolve(result: SolveResult): SolveResult {
  const data = result.observations;
  const observations = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return { finalText: "", usage: result.usage, observations: { ...observations, incomplete: true } };
}

export class SolverFailureError extends Error {
  readonly code: ErrorCode;
  readonly partial: SolveResult;

  constructor(cause: Error & { code: ErrorCode }, result: SolveResult) {
    super(cause.message, { cause });
    this.code = cause.code;
    this.partial = incompleteSolve(result);
  }
}

export class SolverTimeoutError extends PhaseTimeoutError {
  readonly partial: SolveResult;

  constructor(cause: PhaseTimeoutError, result: SolveResult) {
    super("execute", cause.message, { code: "SOLVER_AGENT_TIMEOUT", cause: cause.cause ?? cause });
    this.partial = incompleteSolve(result);
  }
}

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

export async function readUsageCheckpoint(root: string): Promise<(UsageSnapshot & { usage: Usage }) | undefined> {
  try {
    const path = await checkedPath(root, "agent/model-usage.json");
    const info = await stat(path);
    if (!info.isFile() || info.size > 4096) return;
    const snapshot = usageSnapshot(JSON.parse(await readFile(path, "utf8")));
    if (snapshot?.reported || snapshot?.provisional) {
      const { inputTokens, outputTokens, totalTokens } = snapshot.usage;
      if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return;
      // Only recover counters from the runtime-writable checkpoint.
      return { ...snapshot, usage: { inputTokens, outputTokens, totalTokens, ...usageDetails(snapshot.usage) } };
    }
  } catch { /* Optional checkpoint may be absent or invalid. Keep ATIF evidence. */ }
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
  // On matching totals prefer verified request details over a bare native summary.
  const matches = usage.totalTokens != null && usage.totalTokens === result.usage.totalTokens &&
    usage.inputTokens === result.usage.inputTokens && usage.outputTokens === result.usage.outputTokens;
  const richer = matches && !result.usage.modelUsage && result.usage.costUsd == null &&
    tokenDetails.every(key => result.usage[key] == null || result.usage[key] === usage[key]) &&
    (!!usage.modelUsage || tokenDetails.some(key => usage[key] != null && result.usage[key] == null));
  const measured = complete || richer || (usage.totalTokens ?? -1) > (result.usage.totalTokens ?? -1);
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
