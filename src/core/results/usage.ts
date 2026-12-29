import type { TokenCounts, Usage } from "../contracts/result.js";
import { plainObject } from "../validation/json.js";

export const baseTokens = ["inputTokens", "outputTokens", "totalTokens"] as const;
export const tokenDetails = ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;

export function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function count(value: unknown): value is number | null {
  return value === null || nonnegativeInteger(value);
}

function validCounts(value: unknown): value is TokenCounts {
  if (!plainObject(value) || !baseTokens.every(key => count(value[key]))) return false;
  const keys: string[] = [...baseTokens, ...tokenDetails, "costUsd"];
  if (Object.keys(value).some(key => !keys.includes(key))) return false;
  const { inputTokens, outputTokens, totalTokens } = value;
  if (typeof inputTokens === "number" && typeof outputTokens === "number" &&
      typeof totalTokens === "number" && inputTokens + outputTokens !== totalTokens) return false;
  for (const key of tokenDetails) {
    const n = value[key];
    if (n == null) continue;
    const limit = key === "reasoningTokens" ? value.outputTokens : value.inputTokens;
    if (!count(n) || (typeof limit === "number" && n > limit)) return false;
  }
  const cost = value.costUsd;
  return cost == null || (typeof cost === "number" && Number.isFinite(cost) && cost >= 0);
}

export function validModels(value: unknown): value is Record<string, TokenCounts> {
  return plainObject(value) && Object.entries(value).every(([name, counts]) =>
    /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/u.test(name) && validCounts(counts));
}

export function validUsage(value: unknown): value is Usage {
  if (!plainObject(value)) return false;
  const { modelUsage, ...counts } = value;
  if (!validCounts(counts)) return false;
  if (modelUsage === undefined) return true;
  if (!validModels(modelUsage)) return false;
  // Calls without a model ID may leave a gap. Known groups cannot exceed the solve.
  return [...baseTokens, ...tokenDetails].every(key => {
    const total = counts[key];
    return total == null || Object.values(modelUsage).reduce((n, row) => n + (row[key] ?? 0), 0) <= total;
  });
}

// Optional details describe the entire group. Missing counters are never zero.
export function sumDetails(rows: readonly TokenCounts[]): Partial<TokenCounts> {
  const details: Partial<TokenCounts> = {};
  for (const key of [...tokenDetails, "costUsd"] as const) {
    if (!rows.length || rows.some(row => row[key] == null)) continue;
    const sum = rows.reduce((total, row) => total + (row[key] ?? 0), 0);
    if (key === "costUsd" ? Number.isFinite(sum) : Number.isSafeInteger(sum)) details[key] = sum;
  }
  return details;
}

export function sumModels(rows: readonly Pick<Usage, "modelUsage">[]): Record<string, TokenCounts> | undefined {
  const groups = new Map<string, TokenCounts[]>();
  for (const row of rows) for (const [name, counts] of Object.entries(row.modelUsage ?? {})) {
    const group = groups.get(name) ?? [];
    group.push(counts);
    groups.set(name, group);
  }
  if (!groups.size) return;
  return Object.fromEntries([...groups].map(([name, entries]) => {
    const counts: TokenCounts = { inputTokens: null, outputTokens: null, totalTokens: null, ...sumDetails(entries) };
    for (const key of baseTokens) {
      const known = entries.flatMap(row => row[key] ?? []);
      if (known.length) counts[key] = known.reduce((sum, n) => sum + n, 0);
    }
    return [name, counts];
  }));
}

/** Only explicit details, never a zero synthesized from a missing provider counter. */
export function usageDetails(raw: Record<string, unknown> | undefined): Partial<TokenCounts> {
  if (!raw) return {};
  const input = raw.prompt_tokens_details ?? raw.input_tokens_details;
  const output = raw.completion_tokens_details ?? raw.output_tokens_details;
  const read = raw.cacheReadTokens ?? raw.cachedReadTokens ?? raw.cached_input_tokens ?? raw.cache_read_input_tokens ??
    raw.prompt_cache_hit_tokens ?? (plainObject(input) ? input.cached_tokens : undefined) ?? raw.cached_tokens;
  const write = raw.cacheWriteTokens ?? raw.cache_creation_input_tokens ?? (plainObject(input) ? input.cache_write_tokens : undefined);
  const reasoning = raw.reasoningTokens ?? raw.reasoning_output_tokens ?? raw.reasoning_tokens ??
    (plainObject(output) ? output.reasoning_tokens ?? output.thinking_tokens : undefined);
  const cost = raw.costUsd ?? raw.cost_usd;
  return {
    ...(count(read) && read !== null && { cacheReadTokens: read }),
    ...(count(write) && write !== null && { cacheWriteTokens: write }),
    ...(count(reasoning) && reasoning !== null && { reasoningTokens: reasoning }),
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 && { costUsd: cost }),
  };
}
