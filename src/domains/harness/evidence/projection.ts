import type { AttemptRecord } from "../../../core/contracts/result.js";
import type { RequestObservations } from "../../../core/contracts/observations.js";
import type { HarnessObservations } from "../contracts/observations.js";
import { harnessResult, type HarnessResult } from "../result.js";
import { harnessGrade, harnessVerification } from "./assessment.js";
import { resourceEvidence } from "./resources.js";
import { clip, publicPrompt, sha256 } from "./safety.js";
import { isHarnessObservations } from "./validation.js";

export function taskEvidence(result: HarnessResult | undefined, observations: HarnessObservations | undefined, legacy = false) {
  if (!observations) {
    const text = legacy && !result?.steps?.length ? result?.task?.prompt : undefined;
    if (text === undefined) return { status: "missing" as const, inputs: [] };
    const safe = publicPrompt(text);
    const prompt = clip(safe, 32768);
    return { status: "legacy" as const, inputs: [{ benchmarkStep: null, prompt, promptSource: "result" as const,
      ...(prompt !== safe && { truncated: true as const }) }] };
  }
  let partial = observations.dropped.inputs > 0;
  const inputs = observations.inputs.map(item => {
    if (item.truncated || !item.promptSource) partial = true;
    if (item.promptSource !== "result") {
      if (item.prompt === undefined) return item;
      const prompt = publicPrompt(item.prompt);
      return prompt === item.prompt ? item : { ...item, prompt, redacted: true as const };
    }
    const original = result?.task?.prompt;
    if (item.benchmarkStep !== null || original === undefined || sha256(original) !== item.promptDigest) {
      partial = true;
      return { benchmarkStep: item.benchmarkStep, issue: "integrity_failure" as const };
    }
    const safe = publicPrompt(original);
    const prompt = clip(safe, 32768);
    if (prompt !== safe) partial = true;
    return { ...item, prompt, ...(prompt !== safe && { truncated: true as const }) };
  });
  return { status: partial ? "partial" as const : inputs.length ? "observed" as const : "missing" as const,
    inputs, dropped: observations.dropped.inputs };
}

export function requestEvidence(value: RequestObservations) {
  const series = (values: (number | undefined)[]) => {
    const measured = values.filter((item): item is number => item !== undefined).sort((a, b) => a - b);
    const percentile = (fraction: number) => measured[Math.ceil(measured.length * fraction) - 1] ?? null;
    return { observed: measured.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
  };
  const sources = (["pi", "relay"] as const).flatMap(source => {
    const requests = value.requests.filter(request => request.source === source);
    if (!requests.length) return [];
    return [{ layer: source === "pi" ? "sdk" : "http", count: requests.length,
      ttftMs: series(requests.map(r => r.ttftMs)), firstTextMs: series(requests.map(r => r.firstTextMs)),
      firstToolMs: series(requests.map(r => r.firstToolMs)), firstReasoningMs: series(requests.map(r => r.firstReasoningMs)),
      maxGapMs: series(requests.map(r => r.maxGapMs)), durationMs: series(requests.map(r => r.durationMs)),
      retries: requests.filter(r => r.retryOf).length, errors: requests.filter(r => r.status === "error").length,
      truncated: requests.filter(r => r.truncated).length, truncationObserved: requests.filter(r => r.truncated !== undefined).length }];
  });
  return { count: value.requests.length, sources, dropped: value.dropped, reduced: value.reduced };
}

/** This is the sole projection handed to Tracer. No paths, raw verdicts, reference answers, or session messages. */
export function projectHarnessEvidence(attempt: AttemptRecord, raw?: unknown) {
  const observations = isHarnessObservations(raw, attempt.key) ? raw : undefined;
  const result = harnessResult(attempt);
  const grade = harnessGrade(attempt);
  return {
    ...grade,
    task: taskEvidence(result, observations),
    verification: harnessVerification(result, observations?.verification),
    ...(observations && { resources: resourceEvidence(observations),
      context: observations.events.filter(event => event.kind === "context") }),
    ...(raw !== undefined && !observations && { issue: "integrity_failure" as const }),
  };
}

/** Minimal, revalidatable representation for the existing result ingest route. */
export function harnessTraceRecord(record: AttemptRecord, raw?: unknown, harness = false) {
  const observations = isHarnessObservations(raw, record.key) ? raw : undefined;
  if (record.result ? record.result.schema !== "harness.result" : !harness && !observations) return { resultRecord: record };
  const result = harnessResult(record);
  const view = harnessVerification(result, observations?.verification);
  function publicVerdict(item: typeof view.overall) {
    const checks = item.checks?.map(({ id, group, status, reasonCode }) => ({
      id, status, ...(group && { group }), ...(reasonCode && { reasonCode }),
    }));
    const primary = item.primary;
    const details = {
      ...(checks && item.coverage === "failures_only" ? { failedChecks: checks.map(check => ({
        name: check.id, ...(check.group && { group: check.group }) })) } : checks ? { checks, coverage: item.coverage } : {}),
      ...(primary && { primary, coverage: item.coverage, rewards: Object.fromEntries(item.components?.map(c => [c.name, c.value]) ?? []) }),
      ...(item.threshold !== undefined && { passThreshold: item.threshold }),
      ...(item.rule === "submission-failure-zero" && { scoring: item.rule }),
      ...(item.strategy && { evidence: { scoring: "task-native-multistep", strategy: item.strategy } }),
    };
    return { passed: item.passed, ...(item.score !== undefined && { score: item.score }), details };
  }
  const steps = result?.steps?.flatMap(step => {
    const item = view.steps.find(candidate => candidate.benchmarkStep === step.name);
    return item ? [{ name: step.name, startedAt: step.startedAt, finishedAt: step.finishedAt, evidencePath: step.evidencePath,
      errors: [], solve: null, verdict: step.verdict ? publicVerdict(item) : null }] : [];
  });
  const approved = taskEvidence(result, observations);
  // Reuse only a matching, already safe public prompt. Never forward the answer-bearing task object.
  let prompt: string | undefined;
  const inputs = approved.inputs.map(input => {
    if ("issue" in input) return observations?.inputs.find(item => item.benchmarkStep === input.benchmarkStep) ?? { benchmarkStep: input.benchmarkStep };
    if (input.promptSource === "result" && input.prompt !== undefined && input.prompt === result?.task?.prompt) {
      const { prompt: text, ...reference } = input;
      prompt = text;
      return reference;
    }
    return { ...input, ...(input.prompt !== undefined && { promptSource: "snapshot" as const }),
      ...(input.promptSource === "result" && input.prompt !== undefined && { redacted: true as const }) };
  });
  const payload = { solve: null, verdict: result?.verdict ? publicVerdict(view.overall) : null,
    ...(prompt !== undefined && { task: { prompt } }),
    ...(steps?.length && { steps }) };
  const { cleanup: _cleanup, trajectory: _location, ...facts } = record;
  const { reason, ...assessment } = record.assessment;
  const resultRecord: AttemptRecord = {
    ...facts, environments: {},
    assessment: assessment.status === "valid" ? { ...assessment, ...(reason === "Agent deadline" && { reason }) } :
      { ...assessment, reason: record.errors[0]?.code ?? assessment.status },
    ...(record.result && { result: { ...record.result, payload } }),
    errors: record.errors.map(error => ({ ...error, message: error.code, causes: [], details: {}, hint: error.code })),
    ...(record.warnings && { warnings: record.warnings.map(item => ({ ...item, message: item.code })) }),
  };
  return { resultRecord, ...(!record.result && { harnessAttempt: true }), ...(raw !== undefined && { harnessObservations: observations ? { ...observations, inputs } : null }) };
}
