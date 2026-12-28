import type { AttemptKey } from "../../../core/contracts/result.js";
import type { ResourceEvent } from "../contracts/observations.js";
import type { resourceEvidence } from "./resources.js";

type Resources = ReturnType<typeof resourceEvidence>;
export type HarnessResourceTarget = Pick<ResourceEvent, "type" | "scope" | "name" | "instance" | "version">;
export type HarnessResourceSample = { key: AttemptKey; resources?: Resources | { status: string } };
type Fact = "discovered" | "read" | "loaded";
const rate = () => ({ positive: 0, negative: 0, unavailable: 0, unknown: 0, notApplicable: 0 });
const ratio = (n: number, d: number) => d ? n / d : null;

/** One target, one observation per unique attempt. Absence and aggregate inventories do not imply non-use. */
export function summarizeHarnessResource(target: HarnessResourceTarget, samples: readonly HarnessResourceSample[]) {
  const seen = new Set<string>();
  const byFact = { discovered: rate(), read: rate(), loaded: rate() };
  const calls = { succeeded: 0, failed: 0, unresolved: 0 };
  let partial = 0;
  for (const { key, resources } of samples) {
    const id = JSON.stringify([key.runId, key.unitId, key.attemptId]);
    if (seen.has(id)) continue;
    seen.add(id);
    const data = resources && "items" in resources ? resources : undefined;
    const candidates = data?.items.filter(item => item.type === target.type && item.name === target.name
      && item.scope === target.scope && (target.instance === undefined || item.instance === target.instance)
      && (target.version === undefined || item.version?.granularity === target.version.granularity
        && item.version.digest === target.version.digest));
    const row = candidates?.length === 1 ? candidates[0] : undefined;
    if (!data || !row || row.lowerBound) partial++;
    const facts = row?.facts;
    for (const fact of ["discovered", "read", "loaded"] as const) {
      const counts = byFact[fact];
      const state = facts?.[fact];
      if (state === "not_applicable") counts.notApplicable++;
      else if (!facts) counts.unknown++;
      else if (facts.enabled === "no" || facts.materialized === "no" || fact !== "discovered" && facts.available === "no")
        counts.unavailable++;
      else if (fact !== "discovered" && facts.available !== "yes" && facts.read !== "yes" && facts.loaded !== "yes")
        counts.unknown++;
      else if (state === "yes") counts.positive++;
      else if (state === "no" && row?.coverage[fact] === "complete") counts.negative++;
      else counts.unknown++;
    }
    if (!data || !row) continue;
    const groups = new Map<string, { started: number; success: number; failure: number }>();
    for (const index of row.events) {
      const event = data.events[index];
      if (!event || event.fact !== "finished" && event.fact !== "invoked") continue;
      if (!event.callId) { calls.unresolved++; continue; }
      const group = JSON.stringify([event.benchmarkStep, event.session, event.callId]);
      const item = groups.get(group) ?? { started: 0, success: 0, failure: 0 };
      if (event.fact === "invoked" && event.status === "yes") item.started++;
      else if (event.fact === "finished" && event.status === "yes") item.success++;
      else if (event.fact === "finished" && event.status === "error") item.failure++;
      groups.set(group, item);
    }
    for (const item of groups.values()) {
      if (item.started !== 1 || item.success + item.failure !== 1) calls.unresolved++;
      else if (item.success === 1) calls.succeeded++;
      else calls.failed++;
    }
  }
  function describe(fact: Fact) {
    const counts = byFact[fact];
    const denominator = counts.positive + counts.negative;
    return { ...counts, denominator, rate: ratio(counts.positive, denominator), coverage: ratio(denominator, seen.size) };
  }
  const denominator = calls.succeeded + calls.failed;
  return { attempts: seen.size, duplicates: samples.length - seen.size, partial,
    discovered: describe("discovered"), read: describe("read"), loaded: describe("loaded"),
    calls: { ...calls, denominator, successRate: ratio(calls.succeeded, denominator) } };
}
