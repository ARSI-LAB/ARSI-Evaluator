import { fingerprintConfig } from "../../../core/results/run-manifest.js";
import type { AttemptKey, RunManifest } from "../../../core/contracts/result.js";
import { configuration, type HarnessOutcome, type VerificationEvidence } from "./assessment.js";
import type { HarnessObservations } from "../contracts/observations.js";
import { digest, localId } from "./safety.js";

export type HarnessCondition = "protocol" | "source" | "input" | "steps" | "scoring" | "model" | "environment" | "budget" | "resources" | "runtime";
export type ComparisonConditions = Record<HarnessCondition, string | null>;
export type HarnessSample = { key: AttemptKey; selected: boolean; outcome: HarnessOutcome; conditions: ComparisonConditions };
export type ControlledChange = "model" | "environment" | "budget" | "resources" | "runtime";

export function measurementConditions(run: RunManifest, observations: HarnessObservations | undefined,
  verdict: VerificationEvidence): ComparisonConditions {
  const config = configuration(run);
  const { protocol, budget, model, api, provider, reasoningEffort, environment, solver, runtimeVersion, resourceVersion } = config;
  const source = run.source;
  const steps = observations?.inputs;
  const knownSteps = steps?.length && !observations?.dropped.inputs;
  const primary = verdict.components?.find(c => c.primary)?.name;
  const rule = primary && verdict.threshold !== undefined ? [primary, verdict.threshold, verdict.strategy ?? "single"]
    : observations?.scoringId ? [observations.scoringId] : null;
  const provenance = run.runtimeProvenance;
  const resources = digest(resourceVersion) ? resourceVersion :
    solver === "simpleagent" && provenance?.skills === "disabled" && provenance.mcp === "disabled"
      && !observations?.events.some(event => event.kind === "resource" && event.scope === "user" && event.status === "yes")
      ? "disabled" : null;
  const policy = [provenance?.tools ?? null, provenance?.webFetch ?? null, provenance?.webSearch ?? null,
    provenance?.skills ?? null, provenance?.mcp ?? null];
  return {
    protocol: protocol.name && protocol.version ? fingerprintConfig({ ...protocol, layout: run.protocol.layoutVersion }) : null,
    source: source?.source && source.revision && config.benchmark ? fingerprintConfig([config.benchmark, source.source, source.revision,
      source.files.map(file => file.sha256).sort()]) : null,
    steps: knownSteps ? fingerprintConfig(steps.map(step => step.benchmarkStep)) : null,
    input: knownSteps && steps.every(step => digest(step.digest)) ? fingerprintConfig(steps.map(step => step.digest ?? null)) : null,
    scoring: rule ? fingerprintConfig(rule) : null,
    model: model && provider && api ? fingerprintConfig([model, provider, api, reasoningEffort]) : null,
    environment: environment && config.hardware ? fingerprintConfig([environment, config.hardware, config.scheduler, config.concurrency]) : null,
    budget: budget.timeoutSeconds !== null ? fingerprintConfig(budget) : null,
    resources: resources && !observations?.dropped.events ? fingerprintConfig([resources, ...policy]) : null,
    runtime: solver && localId(runtimeVersion) ? fingerprintConfig([solver, runtimeVersion]) : null,
  };
}

const immutable = ["protocol", "source", "input", "steps", "scoring"] as const;
const mutable = ["model", "environment", "budget", "resources", "runtime"] as const;
function binary(outcome: HarnessOutcome) { return outcome === "passed" || outcome === "failed"; }

export function compareHarnessCases(before: HarnessSample | null, after: HarnessSample | null,
  controlled: readonly ControlledChange[] = []) {
  const checks = [...immutable, ...mutable].map(condition => {
    const left = before?.conditions[condition], right = after?.conditions[condition];
    const state: "unknown" | "same" | "changed" = !left || !right ? "unknown" : left === right ? "same" : "changed";
    return { condition, state,
      controlled: mutable.some(key => key === condition && controlled.includes(key)) };
  });
  function transition() {
    if (!before || !after) return "missing" as const;
    if (before.key.runId === after.key.runId || !before.selected || !after.selected) return "not_independent" as const;
    if (before.key.unitId !== after.key.unitId || checks.some(check => check.state === "changed" && !check.controlled))
      return "incompatible" as const;
    if (before.outcome === "score_only" || after.outcome === "score_only") return "score_only" as const;
    if (!binary(before.outcome) || !binary(after.outcome)) return "unavailable" as const;
    if (checks.some(check => check.state === "unknown")) return "unverified" as const;
    if (before.outcome === "passed") return after.outcome === "passed" ? "passed_both" as const : "regressed" as const;
    return after.outcome === "passed" ? "improved" as const : "failed_both" as const;
  }
  return { before: before?.key ?? null, after: after?.key ?? null, checks, transition: transition() };
}

/** One selected result per independent run and unit. Repeated references, allocations and retries are excluded. */
export function summarizeHarnessSamples(samples: readonly HarnessSample[]) {
  const runs = new Map<string, Map<string, HarnessSample>>();
  const duplicates = new Set<string>();
  let excluded = 0;
  for (const sample of samples) {
    if (!sample.selected) { excluded++; continue; }
    const { runId, unitId } = sample.key;
    const cases = runs.get(runId) ?? new Map<string, HarnessSample>();
    const key = JSON.stringify([runId, unitId]);
    const prior = cases.get(unitId);
    if (prior || duplicates.has(key)) {
      excluded++;
      if (prior && (prior.key.attemptId !== sample.key.attemptId || prior.outcome !== sample.outcome)) {
        excluded++;
        cases.delete(unitId);
        duplicates.add(key);
      }
    } else cases.set(unitId, sample);
    runs.set(runId, cases);
  }
  return { excluded, runs: [...runs].map(([runId, values]) => {
    const items = [...values.values()];
    return { runId, samples: items.length, binary: items.filter(item => binary(item.outcome)).length,
      passed: items.filter(item => item.outcome === "passed").length,
      scoreOnly: items.filter(item => item.outcome === "score_only").length,
      unjudged: items.filter(item => !binary(item.outcome) && item.outcome !== "score_only").length };
  }) };
}
