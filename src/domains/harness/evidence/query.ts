import { randomUUID } from "node:crypto";
import type { AttemptKey, FileEntry } from "../../../core/contracts/result.js";
import { OBSERVATION_KIND } from "../../../core/artifacts/request-observations.js";
import { harnessCodec, harnessResult } from "../result.js";
import { configuration, harnessGrade, harnessVerification } from "./assessment.js";
import { compareHarnessCases, measurementConditions, type ControlledChange, type HarnessSample } from "./comparison.js";
import { requestEvidence, taskEvidence } from "./projection.js";
import { resourceEvidence } from "./resources.js";
import { analyzeHarnessTools } from "./tools.js";
import { childSessions } from "./sessions.js";
import { fieldName, localId, record } from "./safety.js";
import { openEvidenceReader, protectedRead, rejectRead, type ReadAttempt } from "../../../plugins/stores/evidence-reader.js";
import { optional, readObservations, readRequests, readTrajectory, trajectories } from "./read.js";
import { boundedPage, page, readStepPage, snippet, type EvidencePage, type EvidenceRange, type StepQuery } from "./steps.js";

const defaults = ["task", "configuration", "verification", "resources", "performance", "deliverables", "trajectory", "behavior"] as const;
export type HarnessField = typeof defaults[number] | "messages" | "toolArguments" | "toolOutputs" | "finalAnswer" | "patch" | "legacyPrompt";
export type HarnessEvidenceOptions = {
  directory: string;
  /** Only the trusted host can authorize units. No implicit access to unlisted splits. */
  unitIds: readonly string[];
  fields?: readonly HarnessField[];
  signal?: AbortSignal;
};
type Ref = { key: AttemptKey; kind: "patch" | "trajectory"; entry: FileEntry }
  | { key: AttemptKey; kind: "finalAnswer" | "requests" | "verification" | "resources" };

function dimensions(input: unknown) {
  if (!record(input)) return {};
  return Object.fromEntries(Object.entries(input).filter(([key, value]) => fieldName(key) &&
    (localId(value) || typeof value === "boolean" || typeof value === "number")).slice(0, 32));
}

function fileAvailability(item: ReadAttempt) {
  if (!item.files) return { status: item.fileIssue ?? "pending" };
  const kinds = new Set(item.files.files.map(file => file.kind));
  return { status: "registered", trajectory: kinds.has("trajectory"),
    requests: kinds.has(OBSERVATION_KIND) || item.files.inlineObservations !== undefined,
    observations: kinds.has("harness-observations"), patch: kinds.has("model-patch") };
}

/** Open a host-scoped local view. No network, lock acquisition, writes or run-supplied executable code. */
export async function openHarnessEvidence(options: HarnessEvidenceOptions) {
  const { directory, signal } = options;
  if (!Array.isArray(options.unitIds) || options.unitIds.some(id => typeof id !== "string")) rejectRead("denied");
  const ids = new Set(options.unitIds);
  const grants = new Set<HarnessField>(options.fields ?? defaults);
  const reader = await protectedRead(signal, () => openEvidenceReader(directory, ids, harnessCodec, signal));
  const { run, units, snapshot } = reader;
  const refs = new Map<string, Ref>();
  const issued = new Map<string, string>();
  function issue(target: Ref) {
    const key = JSON.stringify([target.key, target.kind, "entry" in target && target.entry.path]);
    const prior = issued.get(key);
    if (prior) return prior;
    const id = randomUUID();
    issued.set(key, id);
    refs.set(id, target);
    return id;
  }
  function resolve(ref: string) {
    const value = refs.get(ref) ?? rejectRead("denied");
    const field: HarnessField = value.kind === "requests" ? "performance" : value.kind;
    if (!grants.has(field)) rejectRead("denied");
    return value;
  }
  async function withAttempt<T>(key: AttemptKey, operation: (attempt: ReadAttempt) => Promise<T>) {
    if (key?.runId !== run.runId || !ids.has(key.unitId)) rejectRead("denied");
    const { unitId, attemptId } = key;
    return checked([unitId], async () => {
      const attempt = (await reader.attempts(unitId)).find(item => item.key.attemptId === attemptId) ?? rejectRead("missing");
      return operation(attempt);
    });
  }
  function file(attempt: ReadAttempt, target: Extract<Ref, { entry: FileEntry }>) {
    if (attempt.key.unitId !== target.key.unitId || attempt.key.attemptId !== target.key.attemptId) rejectRead("denied");
    const entry = attempt.files?.files.find(candidate => candidate.path === target.entry.path);
    if (!entry || entry.sha256 !== target.entry.sha256 || entry.size !== target.entry.size || entry.kind !== target.entry.kind)
      rejectRead();
    return entry;
  }
  function summary(item: ReadAttempt) {
    const remote = run.remoteAttempts?.find(state => state.key.unitId === item.key.unitId && state.key.attemptId === item.key.attemptId);
    return { key: { ...item.key }, ordinal: item.ordinal, allocatedAt: item.allocatedAt, selected: item.selected,
      committed: !!item.record, remote: remote?.state ?? null, ...harnessGrade(item.record), evidence: fileAvailability(item) };
  }
  async function checked<T>(unitIds: string[], read: () => Promise<T>) {
    return protectedRead(signal, async () => {
      await reader.check(unitIds);
      const result = await read();
      await reader.check(unitIds);
      return structuredClone(result);
    });
  }
  function deliverables(attempt: ReadAttempt, patch: boolean) {
    if (!attempt.files) return { status: attempt.fileIssue ?? "missing" };
    const items = [...attempt.files.files, ...attempt.files.missing].flatMap(entry => {
      if (entry.kind !== "artifact" && entry.kind !== "model-patch") return [];
      const stage = localId(entry.stage) ? entry.stage : null;
      const format = localId(entry.format) ? entry.format : null;
      const base = { kind: entry.kind, stage, format };
      return ["size" in entry ? { ...base, status: "registered", size: entry.size, sha256: entry.sha256,
        ...(patch && entry.kind === "model-patch" && format === "diff" && { ref: issue({ key: attempt.key, kind: "patch", entry }) }) }
        : { ...base, status: "missing" }];
    });
    return { status: items.length ? "observed" : "unsupported", items };
  }
  function refsFor(attempt: ReadAttempt) {
    return trajectories(attempt).map(entry => ({
      ref: issue({ key: attempt.key, kind: "trajectory", entry }), primary: entry.primary === true, size: entry.size,
      sha256: entry.sha256, benchmarkStep: localId(entry.stage) ? entry.stage : null,
    })).sort((a, b) => Number(b.primary) - Number(a.primary));
  }

  return Object.freeze({
    snapshot, runId: run.runId,
    async listCases(query: EvidencePage = {}) {
      const result = page(units, query);
      return checked(reader.allIds, async () => {
        const items = [];
        for (const unit of result.items) {
          const history = await reader.attempts(unit.id);
          const selected = history.find(item => item.selected);
          items.push({ unitId: unit.id, dimensions: dimensions(unit.dimensions), attempts: history.length,
            selected: selected ? summary(selected) : null, outcome: harnessGrade(selected?.record ?? null).outcome });
        }
        return { ...result, snapshot, items };
      });
    },
    async listAttempts(unitId: string, query: EvidencePage = {}) {
      const options = { ...query };
      return checked([unitId], async () => {
        const selection = page(await reader.attempts(unitId), options);
        return { ...selection, snapshot, history: "allocations", items: selection.items.map(summary) };
      });
    },
    async getAttempt(key: AttemptKey, requested?: readonly HarnessField[]) {
      const fields = new Set(requested ?? grants);
      for (const field of fields) if (!grants.has(field)) rejectRead("denied");
      const include = (field: HarnessField) => fields.has(field);
      return withAttempt(key, async attempt => {
        const result = harnessResult(attempt.record);
        const input = attempt.record && (include("task") || include("resources") || include("verification") || include("behavior")) ? await optional(signal, () => readObservations(reader, attempt)) : undefined;
        const observations = input?.data;
        const issues = input && !observations ? { observations: input.status } : {};
        const performance = include("performance") && attempt.record ? await optional(signal, async () => {
          const value = await readRequests(reader, attempt);
          return { ...requestEvidence(value), ref: issue({ key: attempt.key, kind: "requests" }) };
        }) : undefined;
        const behavior = include("behavior") && attempt.record ? await optional(signal, async () => {
          const trajectory = await readTrajectory(reader, attempt);
          const tools = analyzeHarnessTools(trajectory.steps);
          const sessions = childSessions(trajectory, result?.solve?.usage.totalTokens ?? null);
          return { trajectoryId: trajectory.trajectory_id, complete: trajectory.extra.complete, ...tools, sessions };
        }) : undefined;
        const verification = include("verification") && harnessVerification(result, observations?.verification);
        const task = include("task") && taskEvidence(result, observations,
          include("legacyPrompt") && input?.status === "missing" && !attempt.files?.files.some(entry => entry.kind === "harness-observations"));
        return {
          ...summary(attempt), snapshot, issues,
          ...(include("configuration") && { configuration: configuration(run) }),
          ...(task && { task }),
          ...(include("configuration") && verification && task && include("resources") && {
            conditions: measurementConditions(run, task.inputs.some(item => "issue" in item) ? undefined : observations,
              verification.overall) }),
          ...(verification && { verification: { ...verification,
            ...(result?.verdict && { ref: issue({ key: attempt.key, kind: "verification" }) }) } }),
          ...(include("resources") && { resources: observations ?
            { ...resourceEvidence(observations), ref: issue({ key: attempt.key, kind: "resources" }) } : { status: input?.status ?? "missing" } }),
          ...(include("trajectory") && { trajectories: attempt.files ? refsFor(attempt) : null }),
          ...(include("deliverables") && { deliverables: deliverables(attempt, include("patch")) }),
          ...(include("finalAnswer") && { finalAnswer: result?.solve ?
            { status: "registered", ref: issue({ key: attempt.key, kind: "finalAnswer" }) } : { status: "missing" } }),
          ...(performance && { performance: { ...performance, durationMs: attempt.record?.durationMs,
            queueMs: attempt.record?.readiness?.queueDurationMs ?? null,
            stageMs: Object.fromEntries(Object.entries(attempt.record?.stageDurationMs ?? {}).filter(([name]) => localId(name))),
            costUsd: attempt.record?.accounting?.observations.find(metric => metric.id === "cost"
              && metric.unit === "USD" && metric.source === "executor" && !metric.stage)?.value ?? null,
            inputTokens: result?.solve?.usage.inputTokens ?? null, outputTokens: result?.solve?.usage.outputTokens ?? null,
            totalTokens: result?.solve?.usage.totalTokens ?? null } }),
          ...(behavior && { behavior, context: observations?.events.filter(event => event.kind === "context") ?? null }),
        };
      });
    },
    async readSteps(key: AttemptKey, options: StepQuery = {}) {
      const query = { ...options };
      if (!grants.has("trajectory") || query.messages && !grants.has("messages")
        || query.toolArguments && !grants.has("toolArguments") || query.toolOutputs && !grants.has("toolOutputs")) rejectRead("denied");
      const target = query.ref === undefined ? undefined : resolve(query.ref);
      if (target && target.kind !== "trajectory") rejectRead("denied");
      return withAttempt(key, async attempt => {
        const entry = target ? file(attempt, target) : undefined;
        const doc = await readTrajectory(reader, attempt, entry);
        return { snapshot, ...readStepPage(doc, query, { snapshot }, grants.has("finalAnswer")) };
      });
    },
    async readEvidence(ref: string, options: EvidenceRange & EvidencePage = {}) {
      const target = resolve(ref);
      const { kind } = target;
      const query = { ...options };
      return withAttempt(target.key, async attempt => {
        const meta = { snapshot, key: attempt.key, kind };
        if (target.kind === "trajectory") {
          const doc = await readTrajectory(reader, attempt, file(attempt, target));
          return { ...meta, ...readStepPage(doc, { ...(query.limit !== undefined && { limit: query.limit }),
            ...(query.offset !== undefined && { offset: query.offset }), ...(query.maxBytes !== undefined && { maxBytes: query.maxBytes }) }, meta) };
        }
        if (target.kind === "patch") {
          if (target.entry.kind !== "model-patch" || target.entry.format !== "diff") rejectRead("denied");
          return { ...meta, ...snippet(await reader.text(attempt, file(attempt, target), 8 * 1024 * 1024), query) };
        }
        const result = harnessResult(attempt.record);
        if (kind === "finalAnswer") return { ...meta, ...snippet(result?.solve?.finalText ?? rejectRead("missing"), query) };
        if (kind === "requests") return { ...meta, ...boundedPage((await readRequests(reader, attempt)).requests, query, meta) };
        if (kind === "resources") return { ...meta,
          ...boundedPage(resourceEvidence(await readObservations(reader, attempt)).events, query, meta) };
        const policy = await optional(signal, () => readObservations(reader, attempt));
        const view = harnessVerification(result, policy.data?.verification);
        return { ...meta, ...boundedPage([view.overall, ...view.steps], query, meta) };
      });
    },
  });
}

export type HarnessEvidence = Awaited<ReturnType<typeof openHarnessEvidence>>;

/** Compare only the official selection of each authorized unit. No trajectory or unrequested payload is read. */
export async function compareHarnessRuns(before: HarnessEvidence, after: HarnessEvidence, controlled: readonly ControlledChange[] = []) {
  const changes = [...controlled];
  async function selection(view: HarnessEvidence) {
    const values = new Map<string, HarnessSample | null>();
    let offset: number | null = 0;
    do {
      const result = await view.listCases({ offset, limit: 100 });
      for (const item of result.items) {
        if (!item.selected) {
          values.set(item.unitId, null);
          continue;
        }
        const detail = await view.getAttempt(item.selected.key, ["configuration", "task", "resources", "verification"]);
        if (!detail.conditions) rejectRead("denied");
        values.set(item.unitId, { key: item.selected.key, selected: true, outcome: detail.outcome, conditions: detail.conditions });
      }
      offset = result.nextOffset;
    } while (offset !== null);
    return values;
  }
  const left = await selection(before), right = await selection(after);
  const totals = { passed_both: 0, failed_both: 0, improved: 0, regressed: 0, missing: 0, unavailable: 0,
    score_only: 0, unverified: 0, incompatible: 0, not_independent: 0 };
  const items = [...new Set([...left.keys(), ...right.keys()])].map(unitId => {
    const a = left.get(unitId), b = right.get(unitId);
    const row = compareHarnessCases(a ?? null, b ?? null, changes);
    if (a !== undefined && b !== undefined && (!a || !b)) row.transition = "unavailable";
    totals[row.transition]++;
    return { unitId, ...row, beforeOutcome: a?.outcome ?? (a === null ? "pending" : null),
      afterOutcome: b?.outcome ?? (b === null ? "pending" : null) };
  });
  return { before: before.snapshot, after: after.snapshot, totals,
    comparable: totals.passed_both + totals.failed_both + totals.improved + totals.regressed, items };
}
