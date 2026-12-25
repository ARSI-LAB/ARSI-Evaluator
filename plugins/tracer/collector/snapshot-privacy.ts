import { publicEvidencePrompt, publicEvidenceText } from "arsi-evaluator";
import { credentialField, MASK, snapshotRedactor } from "./snapshot-credentials.js";

export type SnapshotDisclosure = "full" | "public";
type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

/** Keep timing, topology and tool status in shared exports. The original session is local-only. */
export function snapshotTrace(value: unknown): unknown {
  const doc = object(value);
  const steps = Array.isArray(doc.steps) ? doc.steps : [];
  const select = (source: unknown, fields: string[]) => {
    const item = object(source);
    return Object.fromEntries(fields.filter(key => typeof item[key] === "string" || typeof item[key] === "boolean" ||
      typeof item[key] === "number").map(key => [key, item[key]]));
  };
  const numeric = (source: unknown) => Object.fromEntries(Object.entries(object(source)).filter(([, item]) => typeof item === "number"));
  const totals = object(doc.final_metrics);
  return {
    ...select(doc, ["schema_version", "session_id", "trajectory_id", "task_id", "attempt_id", "status"]),
    agent: select(doc.agent, ["name", "version", "model_name"]),
    final_metrics: { ...numeric(totals), extra: select(totals.extra, ["total_tokens", "authoritative"]) },
    extra: select(doc.extra, ["run_id", "task_id", "attempt_id", "complete", "status", "revision", "step_path", "started_at", "ended_at"]),
    ...(Array.isArray(doc.subagent_trajectories) && { subagent_trajectories: doc.subagent_trajectories.map(snapshotTrace) }),
    steps: steps.map(raw => {
      const step = object(raw);
      const extra = object(step.extra);
      const results = object(step.observation).results;
      return {
        ...select(step, ["step_id", "source", "timestamp", "status"]), message: "",
        metrics: numeric(step.metrics),
        extra: {
          ...select(extra, ["type", "evaluation_step"]),
          ancestry: select(extra.ancestry, ["function_name", "function_id", "parent_id"]),
          invocation: select(extra.invocation, ["start_timestamp", "end_timestamp", "status"]),
          ...(Array.isArray(extra.tool_invocations) && { tool_invocations: extra.tool_invocations.map(tool =>
            numeric(select(tool, ["start_timestamp", "end_timestamp"]))) }),
        },
        ...(Array.isArray(step.tool_calls) && { tool_calls: step.tool_calls.map(call => ({
          ...select(call, ["tool_call_id", "function_name"]), arguments: {},
        })) }),
        ...(Array.isArray(results) && { observation: { results: results.map(item => ({
          ...select(item, ["source_call_id"]), content: "",
          ...childReferences(item),
          extra: select(object(item).extra, ["status", "isError", "is_error", "timing_source", "started_at", "ended_at",
            "truncated", "originalBytes", "storedBytes"]),
        })) } }),
      };
    }),
  };
}

function childReferences(source: unknown) {
  const refs = object(source).subagent_trajectory_ref;
  if (!Array.isArray(refs)) return {};
  return { subagent_trajectory_ref: refs.map(ref => {
    const { trajectory_id, session_id } = object(ref);
    return { ...(typeof trajectory_id === "string" && { trajectory_id }), ...(typeof session_id === "string" && { session_id }) };
  }) };
}

/** AgentX metrics are numeric trees. Only retain the strings needed to label and group them. */
export function snapshotSummary(value: unknown): Row {
  const summary = object(value);
  const permitted = new Set(["kind", "schema_version", "schemaVersion", "attemptId", "runId", "unitId",
    "metrics_phase", "profiling", "profiling_metrics", "metrics", "warmup", "networkLatency", "workload",
    "telemetry", "replayCoverage", "concurrency", "measuredConcurrency", "comparable", "upstreamSubmissionValid",
    "incomparableReasons", "upstreamInvalidReasons"]);
  const labels = new Set(["kind", "schema_version", "schemaVersion", "attemptId", "runId", "unitId", "metrics_phase",
    "mode", "variant", "unit", "metric", "deviceId", "chipId", "status", "missingMetrics", "incomparableReasons",
    "upstreamInvalidReasons"]);
  function project(item: unknown, name: string): unknown {
    if (typeof item === "string") return labels.has(name) && /^[\w.:-]{1,160}$/u.test(item) ? item : undefined;
    if (Array.isArray(item)) return item.map(entry => project(entry, name)).filter(entry => entry !== undefined);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, project(entry, key)])
        .filter(([, entry]) => entry !== undefined));
    }
    return item;
  }
  return Object.fromEntries(Object.entries(summary).filter(([key]) => permitted.has(key))
    .map(([key, entry]) => [key, project(entry, key)]));
}

function answerTiming(value: unknown) {
  const { requestId, turn, finalTextMs, truncated } = object(value);
  if (typeof requestId !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(requestId) ||
      typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1 || typeof truncated !== "boolean" ||
      !(finalTextMs === null || typeof finalTextMs === "number" && Number.isFinite(finalTextMs) && finalTextMs >= 0)) return;
  return { requestId, turn, finalTextMs, truncated };
}

type Scope = "metadata" | "trajectory" | "content";

interface SnapshotOptions {
  disclosure?: SnapshotDisclosure;
  traces?: readonly Row[] | null;
  secrets?: readonly (string | undefined)[];
}

export function sanitizeSnapshot(input: Row, options: SnapshotOptions = {}): Row {
  const { disclosure = "public", traces, secrets = [] } = options;
  const redact = snapshotRedactor(secrets);

  function sanitize(value: unknown, path: string, scope: Scope): unknown {
    if (Array.isArray(value)) {
      return value.map((item, index) => {
        // Header tuples and command argument lists can put the key and value in separate entries.
        const previous: unknown = value[index - 1];
        if (typeof previous === "string" && credentialField(previous)) return MASK;
        return sanitize(item, path + "[]", scope);
      });
    }
    if (value && typeof value === "object") {
      const fields: [string, unknown][] = [];
      const name = "name" in value ? value.name : "key" in value ? value.key : undefined;
      for (const [key, item] of Object.entries(value)) {
        if (scope === "metadata" && key === "answer" && path === ".observations.attempts.items[]") {
          const timing = answerTiming(item);
          if (timing) fields.push([key, timing]);
          continue;
        }
        if (/^(?:reference_?answer|hidden_?tests|verification_?log|verdict_?details|native_events|llm_error)$/iu.test(key)) continue;
        if (scope !== "content" && /^(?:answer|raw|artifacts)$/iu.test(key)) continue;
        if (scope === "metadata" && /^(?:reasoning_content|final_text)$/iu.test(key)) continue;
        const safeKey = scope === "metadata" ? publicEvidenceText(redact(key)) : redact(key);
        if (credentialField(key) || (key === "value" && typeof name === "string" && credentialField(name))) {
          if (scope !== "metadata") fields.push([safeKey, MASK]);
          continue;
        }
        const next = /^\w+$/u.test(key) ? path + "." + key : "!";
        const content = scope === "trajectory" && /^(?:arguments|message|content|reasoning_content)$/u.test(key);
        fields.push([safeKey, sanitize(item, next, content ? "content" : scope)]);
      }
      return Object.fromEntries(fields);
    }
    if (typeof value !== "string") return value;
    const text = redact(value);
    if (scope !== "metadata") return text;
    return path === ".rewards[].harness.task.inputs[].prompt" ? publicEvidencePrompt(text) : publicEvidenceText(text);
  }

  // The store's document kind selects the policy. Content cannot opt itself
  // into full disclosure by supplying a "steps" or "disclosure" field.
  const result = object(sanitize(input, "", "metadata"));
  result.disclosure = disclosure;
  if (traces) {
    result.docs = traces.map(({ kind, payload }) => {
      if (kind !== "trajectory") return sanitize(snapshotSummary(payload), "", "metadata");
      if (disclosure === "full") return sanitize(payload, "", "trajectory");
      return sanitize(snapshotTrace(payload), "", "metadata");
    });
    result.sessions = sanitize(traces.map(row => row.session), ".sessions", "metadata");
  }
  return result;
}
