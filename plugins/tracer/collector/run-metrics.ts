import { attemptIdentity, distribution, modelMetrics, sumKnown, type AnswerTiming, type Query } from "./model-metrics.js";
import { combineTools, object } from "./tool-metrics.js";
import { committedCache } from "./token-usage.js";
import { parseJson, type Row, type TraceStore } from "./trace-store.js";

function times(attempts: Row[], key: "phase_ms" | "stage_ms") {
  const groups = new Map<string, number[]>();
  for (const attempt of attempts) {
    for (const [name, value] of Object.entries(object(attempt[key]))) {
      if (typeof value !== "number") continue;
      const values = groups.get(name) ?? [];
      values.push(value);
      groups.set(name, values);
    }
  }
  return [...groups].map(([name, values]) => ({ name, ...distribution(values) })).sort((a, b) => Number(b.p95) - Number(a.p95));
}

function difference(current: unknown, previous: unknown) {
  return typeof current === "number" && typeof previous === "number" ? current - previous : null;
}

function compare(db: TraceStore, current: Row[], parent: string) {
  const run = db.getRun(parent);
  const config = object(parseJson(run?.config));
  const outcomes = db.listOutcomes(parent);
  const previous = new Map(outcomes.filter(row => row.assessment === "valid").map(row => [row.task_id, row]));
  const attempts = db.listAttempts(parent);
  const common = current.flatMap(row => {
    const before = previous.get(row.task_id);
    return before && row.assessment === "valid" ? [{ task: row.task_id, attempt: row.attempt_id,
      success: difference(row.success, before.success), score: difference(row.reward, before.reward),
      latencyMs: difference(row.latency_ms, before.latency_ms), cost: difference(row.cost_usd, before.cost_usd),
      tokens: difference(object(row.tokens).totalTokens, object(before.tokens).totalTokens) }] : [];
  });
  const summary = Object.fromEntries((["success", "score", "latencyMs", "cost", "tokens"] as const).map(key =>
    [key, distribution(common.map(row => row[key]))]));
  return { parent, common: common.length, previous: previous.size, summary,
    previousAttempts: attempts.length, previousRetries: attempts.length - outcomes.length,
    previousRecorded: db.observationAttempts(parent).filter(item => item.sealed).length,
    previousBasis: { benchmark: config.benchmark, model: config.model, scheduler: config.scheduler, budget: object(config.run).timeoutSeconds },
    regressions: common.filter(row => Number(row.success) < 0 || Number(row.score) < 0 || Number(row.latencyMs) > 0)
      .sort((a, b) => Number(a.success) - Number(b.success) || Number(a.score) - Number(b.score) ||
        Number(b.latencyMs) - Number(a.latencyMs)).slice(0, 20) };
}

function attemptDetails(row: Row, selected: boolean, answer?: AnswerTiming) {
  return { task: String(row.task_id), id: String(row.attempt_id), status: row.status, assessment: row.assessment,
    ordinal: row.ordinal, selected, success: row.success, score: row.reward, durationMs: row.latency_ms,
    phases: row.phase_ms, stages: row.stage_ms, queueMs: row.queue_ms, tokens: row.tokens,
    cost: row.cost_usd, errors: row.error_codes, warnings: row.warnings, started: row.started_at,
    finished: row.finished_at, complete: row.accounting_complete, ...(answer && { answer }) };
}

function speed(outcomes: Row[]) {
  const complete = outcomes.filter(row => row.complete === true);
  const starts = outcomes.map(row => Date.parse(String(row.started_at))).filter(Number.isFinite);
  const ends = outcomes.map(row => Date.parse(String(row.finished_at))).filter(Number.isFinite);
  const start = starts.reduce((a, b) => Math.min(a, b), Infinity);
  const end = ends.reduce((a, b) => Math.max(a, b), -Infinity);
  const duration = end - start;
  if (!Number.isFinite(duration) || duration <= 0) return { perMinute: null, points: [] };
  const size = Math.min(24, Math.max(1, Math.ceil(duration / 1000)));
  const points = Array.from({ length: size }, (_, i) => ({ at: start + Math.round(i * duration / size), count: 0 }));
  for (const row of complete) {
    const finished = Date.parse(String(row.finished_at));
    if (Number.isFinite(finished)) points[Math.min(size - 1, Math.max(0, Math.floor((finished - start) * size / duration)))]!.count++;
  }
  return { perMinute: complete.length * 60000 / duration, start, end, points };
}

/** Metrics use only the selected outcome for correctness, and every attempt for spend. */
export function runLabels(config: Row) {
  return {
    modelName: typeof config.model === "string" ? config.model : null,
    ...(typeof config.executor === "string" && { executor: config.executor }),
    ...(typeof config.dataset === "string" && { dataset: config.dataset }),
    ...(typeof config.benchmark === "string" && { benchmark: config.benchmark }),
  };
}

export function runMetrics(db: TraceStore, epoch: string, query: Query = {}) {
  const run = db.getRun(epoch) ?? {};
  const config = object(parseJson(run.config));
  const finished = run.status === "finished";
  const selected = db.listOutcomes(epoch);
  const chosen = new Set(selected.map(attemptIdentity));
  const valid = selected.filter(item => item.assessment === "valid");
  const graded = valid.filter(item => item.success !== null && item.success !== undefined);
  const passed = graded.filter(item => !!item.success).length;
  const sessions = db.listSessions(epoch);
  const trajectories = sessions.filter(row => row.kind === "trajectory");
  const attempts = db.listAttempts(epoch);
  const byId = new Set(attempts.map(attemptIdentity));
  const coverage = db.observationAttempts(epoch);
  const sealed = coverage.filter(row => row.sealed).length;
  const open = coverage.filter(row => !byId.has(attemptIdentity(row)));
  const errors = new Map<string, number>();
  for (const row of attempts) for (const code of Array.isArray(row.error_codes) ? row.error_codes : [])
    errors.set(String(code), (errors.get(String(code)) ?? 0) + 1);
  const totals = Object.fromEntries(["inputTokens", "outputTokens", "totalTokens"].map(name =>
    [name, sumKnown(attempts.map(row => object(row.tokens)[name]))]));
  const cost = sumKnown(attempts.map(row => row.cost_usd));
  const failures = attempts.filter(row => !row.complete || row.success === false || row.success === 0);
  const filtered = attempts.filter(row => !query.task || String(row.task_id).includes(query.task))
    .sort((a, b) => Number(b.latency_ms) - Number(a.latency_ms));
  const offset = query.attemptOffset ?? 0;
  const parent = query.parent || (run.parent_id ? db.findRunByCandidate(String(run.parent_id), epoch)?.epoch : null);
  const { model, agent, answers, liveUsage } = modelMetrics(db, epoch, query, coverage, finished, attempts);
  if (!finished) for (const session of trajectories) {
    const stats = object(session.stats);
    if (!stats.task || !stats.attempt) continue;
    const key = attemptIdentity({ task_id: stats.task, attempt_id: stats.attempt });
    if (!byId.has(key)) liveUsage.trajectory(key, stats);
  }
  const tools = combineTools(sessions.filter(session => {
    const stats = object(session.stats);
    return (!query.attempt || stats.attempt === query.attempt) && (!query.task || String(stats.task).includes(query.task));
  }));
  return {
    epoch, finished, incomplete: db.syncIncomplete(epoch), updated: Date.now(), status: run.status ?? "unknown", started: run.started_at, ended: run.finished_at,
    ...runLabels(config),
    basis: { benchmark: config.benchmark, model: config.model, scheduler: config.scheduler, budget: object(config.run).timeoutSeconds },
    summary: {
      agent, liveUsage: liveUsage.summary(), cache: committedCache(attempts),
      units: selected.length, expected: typeof config.selectedUnits === "number" ? config.selectedUnits : null,
      active: finished ? 0 : open.length, unconfirmed: finished ? open.length : 0,
      attempted: attempts.length, retries: attempts.length - selected.length,
      valid: valid.length, graded: graded.length, passed, passRate: graded.length ? passed / graded.length : null,
      scores: distribution(valid.map(row => typeof row.reward === "number" ? row.reward : null)),
      timeouts: attempts.filter(row => row.status === "timed-out").length, failures: failures.length,
      cleanup: attempts.filter(row => row.cleanup === "unconfirmed").length,
      missing: attempts.filter(row => Array.isArray(row.warnings) && row.warnings.includes("RUNTIME_OBSERVATIONS_INCOMPLETE")).length,
      dropped: coverage.reduce((n, row) => n + Number(row.dropped), 0), reduced: coverage.reduce((n, row) => n + Number(row.reduced), 0),
      recorded: sealed, trajectories: trajectories.length,
      trajectoryTokens: sumKnown(trajectories.map(row => object(object(row.stats).usage).totalTokens)),
      totalCost: cost, tokens: totals, failedCost: sumKnown(failures.map(row => row.cost_usd)),
      failedTokens: sumKnown(failures.map(row => object(row.tokens).totalTokens)),
      perPass: passed && cost.n === attempts.length && attempts.every(row => row.accounting_complete === true) ? Number(cost.value) / passed : null,
      incomplete: attempts.filter(row => row.accounting_complete !== true).length,
      errors: [...errors].map(([code, n]) => ({ code, n })).sort((a, b) => b.n - a.n),
      queue: distribution(attempts.map(row => typeof row.queue_ms === "number" ? row.queue_ms : null)),
      durations: distribution(attempts.map(row => typeof row.latency_ms === "number" ? row.latency_ms : null)),
      speed: speed(selected),
    },
    model, phases: times(attempts, "phase_ms"), stages: times(attempts, "stage_ms"),
    active: open.slice(0, 50).map(row => ({ task: row.task_id, attempt: row.attempt_id })),
    attempts: { offset, matched: filtered.length, items: filtered.slice(offset, offset + (query.limit ?? 50))
      .map(row => attemptDetails(row, chosen.has(attemptIdentity(row)), answers.get(attemptIdentity(row)))) },
    measurements: selected.flatMap(row => Array.isArray(row.measurements) ? row.measurements.map(item =>
      ({ ...object(item), task: row.task_id, attempt: row.attempt_id, assessment: row.assessment })) : []),
    tools, comparison: parent && parent !== epoch ? compare(db, selected, String(parent)) : null,
  };
}
