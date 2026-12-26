import type { AttemptRecord, RunManifest } from "../../../core/contracts/result.js";
import { attemptTimeoutKind } from "../../../core/results/evaluation-outcome.js";
import type { VerifyResult } from "../../shared/verdict.js";
import type { HarnessResult } from "../result.js";
import type { HarnessObservations } from "../contracts/observations.js";
import { localId, record } from "./safety.js";

export type HarnessOutcome = "passed" | "failed" | "score_only" | "unavailable" | "pending";

export function harnessGrade(attempt: AttemptRecord | null) {
  const assessment = attempt?.assessment;
  const valid = assessment?.status === "valid";
  const outcome: HarnessOutcome = !attempt ? "pending" : !valid ? "unavailable"
    : assessment.passed === true ? "passed" : assessment.passed === false ? "failed"
    : assessment.score !== undefined ? "score_only" : "unavailable";
  const timeout = attempt && (attemptTimeoutKind(attempt) ??
    (attempt.errors.some(item => item.code === "SOLVER_AGENT_TIMEOUT" && item.stage === "solve") ? "agent" : null));
  return {
    outcome, executionStatus: attempt?.executionStatus ?? "pending",
    assessment: assessment ? { status: assessment.status, ...(valid && assessment.score !== undefined && { score: assessment.score }),
      ...(valid && assessment.passed !== undefined && { passed: assessment.passed }),
      ...(assessment.reason === "Agent deadline" && { reason: assessment.reason }) } : null,
    timeout, cleanup: attempt?.cleanupStatus ?? null,
    errors: attempt?.errors.map(({ code, phase, stage }) => ({ code, phase, ...(localId(stage) && { stage }) })) ?? [],
    collection: attempt ? { status: attempt.collection.status, groups: Object.fromEntries(
      Object.entries(attempt.collection.groups).filter(([name]) => localId(name))) } : null,
  };
}

type Check = { id: string; group?: string; status: "passed" | "failed" | "skipped" | "error" | "unknown"; reasonCode?: string };
type Component = { name: string; value: number; primary: boolean };
export type VerificationEvidence = {
  benchmarkStep: string | null;
  passed: boolean | null;
  score?: number;
  coverage: "complete" | "partial" | "failures_only" | "unsupported";
  checks?: Check[];
  components?: Component[];
  primary?: string;
  threshold?: number;
  strategy?: "final" | "mean";
  rule?: "submission-failure-zero" | "threshold";
  passedCount?: number;
  total?: number;
  passRate?: number;
};

function verdictView(verdict: VerifyResult | null, step: string | null, policy?: HarnessObservations["verification"]): VerificationEvidence {
  const result: VerificationEvidence = { benchmarkStep: step, passed: verdict?.passed ?? null, coverage: "unsupported",
    ...(verdict?.score !== undefined && { score: verdict.score }) };
  const details = verdict?.details;
  if (!record(details)) return result;
  if (policy === "harbor" && record(details.rewards) && localId(details.primary)) {
    const rewards = Object.entries(details.rewards);
    const components = rewards.slice(0, 128).flatMap(([name, value]) =>
      localId(name) && typeof value === "number" && Number.isFinite(value) ? [{ name, value, primary: name === details.primary }] : []);
    result.primary = details.primary;
    if (components.length) result.components = components;
    const evidence = details.evidence;
    if (record(evidence) && evidence.scoring === "task-native-multistep"
      && (evidence.strategy === "final" || evidence.strategy === "mean")) result.strategy = evidence.strategy;
    result.coverage = details.coverage !== "partial" && components.length === rewards.length && components.some(item => item.primary)
      ? "complete" : "partial";
    if (typeof details.passThreshold === "number" && Number.isFinite(details.passThreshold)) {
      result.threshold = details.passThreshold;
      result.rule = details.scoring === "submission-failure-zero" ? "submission-failure-zero" : "threshold";
    }
  }
  if (policy !== "checks") return result;
  const full = Array.isArray(details.checks);
  const raw = full ? details.checks : details.failedChecks;
  if (!Array.isArray(raw)) return result;
  const checks: Check[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, 256)) {
    if (!record(item)) continue;
    const id = item.id ?? item.name;
    if (!localId(id) || item.group !== undefined && !localId(item.group)) continue;
    const key = JSON.stringify([item.group, id]);
    if (ids.has(key)) continue;
    ids.add(key);
    const state = full ? item.status : "failed";
    const status = state === "passed" || state === "failed" || state === "skipped" || state === "error" ? state : "unknown";
    checks.push({ id, status, ...(localId(item.group) && { group: item.group }),
      ...(localId(item.reasonCode) && { reasonCode: item.reasonCode }) });
  }
  result.checks = checks;
  result.coverage = checks.length !== raw.length ? "partial" : !full ? "failures_only"
    : details.coverage === "complete" ? "complete" : "partial";
  if (result.coverage === "complete" && checks.length && checks.every(c => c.status === "passed" || c.status === "failed")) {
    result.total = checks.length;
    result.passedCount = checks.filter(c => c.status === "passed").length;
    result.passRate = result.passedCount / result.total;
  }
  return result;
}

export function harnessVerification(result: HarnessResult | undefined, policy?: HarnessObservations["verification"]) {
  return { overall: verdictView(result?.verdict ?? null, null, policy),
    steps: result?.steps?.filter(step => localId(step.name)).map(step => verdictView(step.verdict, step.name, policy)) ?? [] };
}

export function configuration(run: RunManifest) {
  const config = record(run.configSummary) ? run.configSummary : {};
  const details = record(config.evaluation) ? config.evaluation : {};
  const runOptions = record(config.run) ? config.run : {};
  const identity = run.runtimeProvenance ?? {};
  const safe = (id: unknown) => localId(id) ? id : null;
  const duration = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  return {
    protocol: { name: safe(run.protocol.name), version: safe(run.protocol.version),
      resultSchema: safe(run.protocol.resultSchema), resultVersion: run.protocol.resultVersion },
    benchmark: safe(config.benchmark), model: safe(config.model), api: safe(config.api), provider: safe(config.provider),
    reasoningEffort: safe(config.reasoningEffort), solver: safe(config.executor), environment: safe(config.environment),
    scheduler: safe(config.scheduler), hardware: safe(config.hardware), concurrency: duration(details.concurrency),
    resourceVersion: safe(identity.solverResourceContent)?.replace(/^sha256:/u, "") ?? null, runtimeVersion: safe(identity.runtimeSourceContent ?? identity.runtimeContent),
    sourceRevision: safe(run.source?.revision),
    budget: { timeoutSeconds: duration(runOptions.timeoutSeconds), solveSeconds: duration(details.solveTimeoutSeconds),
      maxTokens: duration(details.maxTokens), maxTurns: duration(details.maxTurns),
      contextWindow: duration(details.contextWindow), maxAttempts: duration(details.maxAttempts),
      verifySeconds: duration(details.verifyTimeoutSeconds), scoreAfterSolveTimeout:
        typeof details.scoreAfterSolveTimeout === "boolean" ? details.scoreAfterSolveTimeout : null },
  };
}
