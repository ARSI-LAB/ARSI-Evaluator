import type { ModelRequest } from "arsi-evaluator";
import type { Row } from "./trace-store.js";
import { object } from "./tool-metrics.js";

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function emptyUsage() {
  return { samples: 0, pairs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheInput: 0, cacheSamples: 0 };
}

type Usage = ReturnType<typeof emptyUsage>;
const fields = ["samples", "pairs", "inputTokens", "outputTokens", "cachedTokens", "cacheInput", "cacheSamples"] as const;

export function addUsage(sum: Usage, input: unknown, output: unknown, cached: unknown): void {
  sum.samples++;
  if (count(input) && count(output)) {
    sum.pairs++;
    sum.inputTokens += input;
    sum.outputTokens += output;
  }
  if (count(input) && count(cached) && cached <= input) {
    sum.cacheSamples++;
    sum.cachedTokens += cached;
    sum.cacheInput += input;
  }
}

function totals(sum: Usage) {
  return {
    samples: sum.samples, pairs: sum.pairs, inputTokens: sum.pairs ? sum.inputTokens : null,
    outputTokens: sum.pairs ? sum.outputTokens : null, totalTokens: sum.pairs ? sum.inputTokens + sum.outputTokens : null,
    cacheSamples: sum.cacheSamples, cachedTokens: sum.cacheSamples ? sum.cachedTokens : null,
    cacheInput: sum.cacheSamples ? sum.cacheInput : null, cacheHitRate: sum.cacheInput ? sum.cachedTokens / sum.cacheInput : null,
  };
}

export function committedCache(attempts: Row[]) {
  const sum = emptyUsage();
  for (const attempt of attempts) {
    const usage = object(attempt.tokens);
    addUsage(sum, usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? usage.cachedTokens);
  }
  return totals(sum);
}

/** One source per open attempt. Official attempts are excluded by the caller.
 * Cache hits are only divided by inputs from exactly the same samples. */
export class LiveUsage {
  private readonly candidates = new Map<string, Partial<Record<"pi" | "relay" | "trajectory" | "steps", Usage>>>();

  observe(id: string, request: ModelRequest): void {
    if (request.status === "running") return;
    const entry = this.candidates.get(id) ?? {};
    const sum = entry[request.source] ??= emptyUsage();
    addUsage(sum, request.inputTokens, request.outputTokens, request.cachedTokens);
    this.candidates.set(id, entry);
  }

  trajectory(id: string, stats: Row): void {
    const entry = this.candidates.get(id) ?? {};
    const value = object(stats.usage);
    const sum = emptyUsage();
    addUsage(sum, value.inputTokens, value.outputTokens, value.cachedTokens);
    if (sum.pairs && stats.completed === true) entry.trajectory = sum;
    const steps = object(stats.stepUsage);
    if (fields.every(field => count(steps[field])) && steps.pairs) {
      const copy = emptyUsage();
      for (const key of fields) copy[key] = Number(steps[key]);
      entry.steps = copy;
    } else if (sum.pairs && !entry.trajectory) entry.steps = sum;
    this.candidates.set(id, entry);
  }

  summary() {
    const total = emptyUsage();
    const sources = { trajectory: 0, relay: 0, pi: 0, steps: 0 };
    let attempts = 0, requestSamples = 0, requestPairs = 0;
    for (const entry of this.candidates.values()) {
      // A failed request can have no usage and no ATIF step. Its absence from
      // the step totals must never turn partial request coverage into 100%.
      const preferSdk = !entry.relay || (entry.pi?.pairs && entry.relay.pairs < entry.relay.samples &&
        (entry.pi.pairs === entry.pi.samples || entry.pi.pairs > entry.relay.pairs));
      const request = preferSdk ? "pi" : "relay";
      const observed = entry[request];
      requestSamples += observed?.samples ?? 0;
      requestPairs += observed?.pairs ?? 0;
      const source = entry.trajectory ? "trajectory" : observed?.pairs ? request : "steps";
      const sum = entry[source];
      if (!sum) { total.samples += observed?.samples ?? 0; continue; }
      sources[source]++;
      attempts++;
      for (const key of fields) total[key] += sum[key];
    }
    return { ...totals(total), attempts, sources, requestSamples, requestPairs };
  }
}
