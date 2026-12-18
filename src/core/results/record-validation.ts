import { isPhase } from "../contracts/result.js";
import { isJsonValue as jsonValue, plainObject as object } from "../validation/json.js";
import { evidencePath } from "../artifacts/artifacts.js";
import type { AttemptRecord } from "../contracts/result.js";
import { isErrorCode } from "../errors/registry.js";
import { validFailureMetadata } from "../errors/validation.js";

const validStage = (name: unknown) => text(name) && /^[a-z][a-z0-9_-]{0,63}$/u.test(name);
function text(value: unknown): value is string {
  return typeof value === "string";
}
function elapsed(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function tokenCount(value: unknown): boolean {
  return value === null || (elapsed(value) && Number.isSafeInteger(value));
}
function timestamp(value: unknown): boolean {
  return text(value) && Number.isFinite(Date.parse(value));
}
function invalid(field: string): never {
  throw new TypeError(`STORE_RECORD_INVALID: malformed ${field}`);
}
export function assertUsage(usage: unknown): asserts usage is import("../contracts/result.js").Usage {
  if (!object(usage) || Object.keys(usage).length !== 3 || !["inputTokens", "outputTokens", "totalTokens"].every(name => tokenCount(usage[name]))) invalid("usage");
}

export function assertAccounting(value: unknown): asserts value is NonNullable<AttemptRecord["accounting"]> {
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.complete !== "boolean" ||
      !Array.isArray(value.observations)) invalid("accounting");
  const keys = new Set<string>();
  for (const m of value.observations) {
    if (!object(m) || Object.keys(m).some(field => !["id", "unit", "value", "source", "stage", "complete"].includes(field)) ||
        ![m.id, m.source, m.unit].every(x => text(x) && x.trim()) || (m.stage !== undefined && !text(m.stage)) ||
        typeof m.complete !== "boolean" || !(m.value === null || elapsed(m.value))) invalid("meter");
    const key = JSON.stringify([m.source, m.id, m.unit, m.stage]);
    if (keys.has(key)) invalid("duplicate meter");
    keys.add(key);
  }
}

export function validFailure(error: unknown): error is import("../contracts/result.js").Failure {
  return object(error) && text(error.phase) && isPhase(error.phase) && (error.stage === undefined || validStage(error.stage)) && text(error.code) && text(error.message) && validFailureMetadata(error);
}

/** Persisted JSON and remote workers are validation boundaries, even when callers are typed. */
export function assertAssessment(value: unknown): asserts value is import("../contracts/result.js").Assessment {
  if (!object(value) || !["valid", "invalid", "unavailable"].includes(String(value.status)) ||
    !text(value.status) || (value.status !== "valid" || value.reason !== undefined) && (!text(value.reason) || !value.reason.trim()))
    invalid("assessment");
  const allowed = value.status === "valid" ? ["status", "passed", "score", "reason"] : ["status", "reason"];
  if (Object.keys(value).some(key => !allowed.includes(key)) ||
      value.passed !== undefined && typeof value.passed !== "boolean" ||
      value.score !== undefined && (typeof value.score !== "number" || !Number.isFinite(value.score)))
    invalid("assessment");
}

const recordFields = new Set(["schemaVersion", "key", "executionStatus", "cleanup", "cleanupStatus", "assessment", "result",
  "stages", "accounting", "errors", "warnings", "collection", "trajectory", "environments", "startedAt", "finishedAt",
  "durationMs", "phaseDurationMs", "stageDurationMs", "readiness"]);

export function assertAttemptRecord(value: unknown, protocol?: import("../contracts/protocol.js").ProtocolIdentity): asserts value is AttemptRecord {
  if (!object(value) || value.schemaVersion !== 4 || Object.keys(value).some(field => !recordFields.has(field))) invalid("attempt schema");
  const key = value.key;
  if (!object(key) || Object.keys(key).length !== 3 || !["runId", "unitId", "attemptId"].every(name => text(key[name]) && key[name] !== "")) invalid("key");
  if (!text(value.executionStatus) || !["completed", "timed-out", "failed", "cancelled"].includes(value.executionStatus) ||
    value.cleanupStatus !== "cleaned" && value.cleanupStatus !== "unconfirmed") invalid("outcome");
  if (value.cleanup !== undefined) {
    const c = value.cleanup;
    if (!object(c) || Object.keys(c).some(k => !["budgetMs", "completed", "issues", "quarantine"].includes(k)) ||
        !elapsed(c.budgetMs) || c.budgetMs === 0 || !Number.isSafeInteger(c.completed) || Number(c.completed) < 0 ||
        (c.quarantine !== undefined && (value.cleanupStatus !== "unconfirmed" || !text(c.quarantine) ||
          !/^[^/\\\s]+\/arsi-[a-zA-Z0-9_-]+$/u.test(c.quarantine))) ||
        !Array.isArray(c.issues) || c.issues.some(event => !object(event) ||
          Object.keys(event).some(k => !["id", "phase", "durationMs", "status", "blockedBy"].includes(k)) ||
          !text(event.id) || !text(event.phase) || !["stop", "confirm", "collect", "release"].includes(event.phase) ||
          !text(event.status) || !["skipped", "failed", "timed-out", "unconfirmed"].includes(event.status) ||
          !elapsed(event.durationMs) || (event.blockedBy !== undefined && !text(event.blockedBy)))) invalid("cleanup");
  }
  assertAssessment(value.assessment);
  const result = value.result;
  if (result !== undefined && (!object(result) || Object.keys(result).length !== 3 ||
      !text(result.schema) || !/^[a-z][a-z0-9.-]+$/u.test(result.schema) || !Number.isSafeInteger(result.version) || Number(result.version) < 1 ||
      !jsonValue(result.payload) || (protocol && (protocol.resultSchema !== result.schema || protocol.resultVersion !== result.version))))
    invalid("domain result");
  if (value.assessment.status === "valid" &&
     (value.executionStatus !== "completed" && value.executionStatus !== "timed-out" || result === undefined)) invalid("valid outcome");
  if (value.executionStatus === "completed" && result === undefined) invalid("missing result");
  if (value.accounting !== undefined) assertAccounting(value.accounting);
  if (value.stages !== undefined && (!Array.isArray(value.stages) || value.stages.some(s => !object(s) || Object.keys(s).some(k => !["name", "durationMs", "sequence"].includes(k)) || (s.sequence !== undefined && !Number.isSafeInteger(s.sequence)) || !text(s.name) || !s.name.trim() || !elapsed(s.durationMs)))) invalid("stages");
  if (!Array.isArray(value.errors) || !value.errors.every(validFailure)) invalid("errors");
  if (value.executionStatus !== "completed" && !value.errors.length) invalid("missing failure");
  if (value.executionStatus === "timed-out" && !value.errors.some(error => error.code.endsWith("_TIMEOUT"))) invalid("missing timeout");
  if (
    value.warnings !== undefined &&
    (!Array.isArray(value.warnings) ||
      !value.warnings.every(
        warning =>
          object(warning) &&
          text(warning.phase) &&
          isPhase(warning.phase) && (warning.stage === undefined || validStage(warning.stage)) &&
          isErrorCode(warning.code) &&
          text(warning.message) && Object.keys(warning).every(key => ["phase", "stage", "code", "message"].includes(key)),
      ))
  )
    invalid("warnings");
  if (value.cleanupStatus === "cleaned" && value.errors.some(error => object(error) && error.phase === "cleanup")) invalid("cleanupStatus");
  const completeness = ["complete", "partial", "missing", "not-produced"];
  if (
    !object(value.collection) || Object.keys(value.collection).length !== 2 ||
    !text(value.collection.status) || !completeness.includes(value.collection.status) ||
    !object(value.collection.groups) || !Object.values(value.collection.groups).every(group =>
      object(group) && text(group.status) && completeness.includes(group.status) &&
      ["expected", "collected", "missing", "incomplete"].every(k => Number.isSafeInteger(group[k]) && Number(group[k]) >= 0))
  )
    invalid("collection");
  if (value.trajectory !== undefined) {
    try {
      if (!text(value.trajectory) || !value.trajectory.endsWith(".json") || evidencePath(value.trajectory) !== value.trajectory) invalid("trajectory");
    } catch { invalid("trajectory"); }
  }
  if (!object(value.environments) || !jsonValue(value.environments)) invalid("environments");
  if (!timestamp(value.startedAt) || !timestamp(value.finishedAt) || !elapsed(value.durationMs)) invalid("timing");
  if (value.readiness !== undefined && (!object(value.readiness) || Object.keys(value.readiness).length !== 3 ||
    !text(value.readiness.roundId) || !value.readiness.roundId || !timestamp(value.readiness.readyAt) ||
    !elapsed(value.readiness.queueDurationMs))) invalid("readiness");
  if (
    (value.stageDurationMs !== undefined && (!object(value.stageDurationMs) || !Object.entries(value.stageDurationMs).every(([name, ms]) => validStage(name) && elapsed(ms)))) ||
    !object(value.phaseDurationMs) ||
    !Object.entries(value.phaseDurationMs).every(([phase, duration]) => isPhase(phase) && elapsed(duration))
  )
    invalid("phaseDurationMs");
}
