import type { AttemptKey } from "../../../core/contracts/result.js";
import type { HarnessObservations, HarnessPreview, PublicInputEvidence, RuntimeObservation } from "../contracts/observations.js";
import { allowedKeys, count, digest, fieldName, localId, publicPrompt, publicText, record, sha256 } from "./safety.js";

function oneOf(value: unknown, ...choices: string[]): boolean {
  return typeof value === "string" && choices.includes(value);
}

function compaction(value: unknown): boolean {
  const numbers = ["startedAt", "calls", "tokensBefore", "estimatedTokensAfter"];
  if (!record(value) || !allowedKeys(value, ["trigger", "status", "durationMs", "usage", ...numbers]) ||
      !oneOf(value.trigger, "manual", "threshold", "overflow") ||
      !oneOf(value.status, "completed", "cancelled", "error", "interrupted") ||
      !numbers.every(key => value[key] === undefined || count(value[key])) ||
      value.durationMs !== undefined && !(typeof value.durationMs === "number" && Number.isFinite(value.durationMs) && value.durationMs >= 0))
    return false;
  const usage = value.usage;
  return usage === undefined || record(usage) && usage.source === "session" &&
    allowedKeys(usage, ["source", "inputTokens", "outputTokens", "cachedTokens", "cacheWriteTokens"]) &&
    count(usage.inputTokens) && count(usage.outputTokens) &&
    (usage.cachedTokens === undefined || count(usage.cachedTokens)) &&
    (usage.cacheWriteTokens === undefined || count(usage.cacheWriteTokens));
}

export function runtimeEvent(value: unknown): value is RuntimeObservation {
  if (!record(value) || !oneOf(value.source, "activation", "configuration", "benchmark", "pi", "codex", "dsh", "runtime")
    || value.callId !== undefined && !localId(value.callId)
    || value.session !== undefined && !localId(value.session)
    || value.turn !== undefined && !count(value.turn)) return false;
  const common = ["kind", "source", "callId", "session", "turn"];
  if (value.kind === "dropped") return count(value.count) && allowedKeys(value, [...common, "count"]);
  if (value.kind === "context") return allowedKeys(value, [...common, "fact", "reason", "compaction", "inputAfterCompaction"])
    && (value.compaction === undefined || value.fact === "compaction" && compaction(value.compaction))
    && (value.inputAfterCompaction === undefined || oneOf(value.fact, "stop", "generation_truncated") && count(value.inputAfterCompaction))
    && oneOf(value.fact, "compaction", "preview_clipped", "tool_truncated", "generation_truncated", "stop")
    && (value.reason === undefined || oneOf(value.reason, "length", "stop", "toolUse", "error", "aborted", "pending", "deferred", "other"));
  if (!oneOf(value.scope, "user", "task", "workspace", "builtin", "plugin", "unknown")) return false;
  if (value.kind === "inventory") return allowedKeys(value, [...common, "type", "scope", "fact", "count"])
    && value.type === "skill" && count(value.count) && oneOf(value.fact, "discovered", "excluded", "invalid");
  return value.kind === "resource" && allowedKeys(value,
    [...common, "type", "scope", "name", "fact", "status", "error", "version", "instance"])
    && localId(value.name) && (value.instance === undefined || localId(value.instance))
    && oneOf(value.type, "skill", "mcp", "plugin", "extension", "instruction", "subagent", "tool")
    && oneOf(value.fact, "configured", "enabled", "materialized", "available", "discovered", "read", "loaded", "invoked", "finished")
    && oneOf(value.status, "yes", "no", "error")
    && (value.error === undefined || value.status === "error" && oneOf(value.error, "installation", "read", "call"))
    && (value.version === undefined || record(value.version) && allowedKeys(value.version, ["digest", "granularity"])
      && digest(value.version.digest) && oneOf(value.version.granularity, "item", "collection"));
}

function step(value: unknown): value is string | null {
  return value === null || localId(value);
}

function validInput(value: unknown): value is PublicInputEvidence {
  return record(value) && step(value.benchmarkStep)
    && allowedKeys(value, ["benchmarkStep", "prompt", "truncated", "redacted", "promptDigest", "promptSource", "attachments", "constraints", "digest"])
    && (value.digest === undefined || digest(value.digest))
    && (value.truncated === undefined || value.truncated === true)
    && (value.redacted === undefined || value.redacted === true && value.promptSource === "snapshot")
    && (value.promptSource === undefined ? value.prompt === undefined && value.promptDigest === undefined
      : digest(value.promptDigest) && (value.promptSource === "result" ? value.prompt === undefined
        : value.promptSource === "snapshot" && typeof value.prompt === "string" && (value.prompt === publicPrompt(value.prompt) || value.prompt === publicText(value.prompt))
          && (value.truncated || value.redacted || value.promptDigest === sha256(value.prompt))))
    && (value.attachments === undefined || Array.isArray(value.attachments) && value.attachments.every(item =>
      record(item) && allowedKeys(item, ["name", "kind", "sha256"]) && digest(item.sha256)
      && oneOf(item.kind, "image", "pdf") && (item.name === undefined || localId(item.name))))
    && (value.constraints === undefined || record(value.constraints) && Object.entries(value.constraints).every(([key, item]) =>
      fieldName(key) && (typeof item === "string" ? publicText(item) === item : typeof item === "boolean" || Number.isFinite(item))));
}

function validEvent(item: unknown): boolean {
  if (!record(item)) return false;
  const { benchmarkStep, ...event } = item;
  return step(benchmarkStep) && event.kind !== "dropped" && runtimeEvent(event);
}

export function isHarnessPreview(value: unknown): value is HarnessPreview {
  if (!record(value) || !count(value.sequence) || value.sequence < 1 || value.sequence > 2048) return false;
  const keys = ["kind", "sequence"];
  if (value.kind === "stage") return allowedKeys(value, [...keys, "stage", "at", "benchmarkStep"])
    && oneOf(value.stage, "preparing", "solving", "awaiting_verification", "verifying", "finalizing")
    && step(value.benchmarkStep) && count(value.at);
  if (value.kind === "coverage") return allowedKeys(value, [...keys, "inputs", "events"])
    && count(value.inputs) && count(value.events);
  if (value.kind === "input") return allowedKeys(value, [...keys, "input"]) && validInput(value.input)
    && value.input.promptSource !== "result" && (!value.input.prompt || Buffer.byteLength(value.input.prompt) <= 32768)
    && Buffer.byteLength(JSON.stringify(value.input)) <= 112 * 1024;
  return value.kind === "event" && allowedKeys(value, [...keys, "event"]) && validEvent(value.event);
}

export function isHarnessObservations(value: unknown, key: AttemptKey): value is HarnessObservations {
  if (!record(value) || value.schemaVersion !== 1
    || !allowedKeys(value, ["schemaVersion", "key", "inputs", "events", "dropped", "verification", "scoringId"])
    || !record(value.key) || !allowedKeys(value.key, ["runId", "unitId", "attemptId"]) || value.key.runId !== key.runId
    || value.key.unitId !== key.unitId || value.key.attemptId !== key.attemptId
    || !Array.isArray(value.inputs) || !value.inputs.every(validInput)
    || new Set(value.inputs.map(input => input.benchmarkStep)).size !== value.inputs.length
    || !Array.isArray(value.events) || !record(value.dropped)
    || !allowedKeys(value.dropped, ["inputs", "events", "steps"])
    || !count(value.dropped.inputs) || !count(value.dropped.events)
    || !Array.isArray(value.dropped.steps) || !value.dropped.steps.every(step)
    || value.scoringId !== undefined && !localId(value.scoringId)
    || value.verification !== undefined && !oneOf(value.verification, "harbor", "checks")) return false;
  return value.events.every(validEvent);
}
