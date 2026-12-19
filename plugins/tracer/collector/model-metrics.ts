import type { ModelRequest } from "arsi-evaluator";
import type { Row, TraceStore } from "./trace-store.js";

export function distribution(values: Array<number | undefined | null>) {
  const sorted = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  const p = (f: number) => sorted[Math.ceil(n * f) - 1] ?? null;
  return { n, mean: n ? sorted.reduce((sum, v) => sum + v, 0) / n : null,
    min: sorted[0] ?? null, p50: p(.5), p90: p(.9), p95: p(.95), p99: p(.99), max: sorted.at(-1) ?? null };
}

export function sumKnown(values: unknown[]) {
  let total = 0, n = 0;
  for (const value of values) if (typeof value === "number" && Number.isFinite(value)) { n++; total += value; }
  return { n, value: n ? total : null };
}

export type Query = {
  source?: string; attempt?: string; task?: string; status?: string; minInput?: number; maxInput?: number;
  minConcurrency?: number; order?: string; offset?: number; limit?: number; attemptOffset?: number; parent?: string;
};

type RequestRow = ModelRequest & {
  task: string; attempt: string; activeMs?: number; tpotMs?: number; outputPerSecond?: number;
  concurrency: number; sealed: boolean;
  finalTextMs?: number;
};

export type AnswerTiming = {
  requestId: string;
  turn: number;
  finalTextMs: number | null;
  truncated: boolean;
};

// Use the complete, sealed turn sequence. A filtered list can end on a tool
// preamble, and ordering by wall time can reverse two requests after a clock step.
function finalAnswer(rows: RequestRow[]): AnswerTiming | undefined {
  if (rows.some(row => row.piTurn === undefined || row.agentOffsetMs === undefined)) return;
  rows.sort((a, b) => Number(a.piTurn) - Number(b.piTurn));
  let previous = 0;
  for (const [index, row] of rows.entries()) {
    if (row.piTurn !== index + 1 || row.agentOffsetMs === undefined || row.agentOffsetMs < previous) return;
    previous = row.agentOffsetMs;
  }
  const last = rows.at(-1);
  if (!last?.answerCandidate || last.status !== "completed") return;
  if (last.firstTextMs !== undefined) last.finalTextMs = Math.round((previous + last.firstTextMs) * 1000) / 1000;
  return { requestId: last.id, turn: rows.length, finalTextMs: last.finalTextMs ?? null, truncated: !!last.truncated };
}

function histogram(rows: RequestRow[]) {
  const buckets = Array<number>(12).fill(0);
  let maximum: number | null = null;
  for (const row of rows) {
    if (!row.gaps || row.stream !== "events") continue;
    for (const [i, n] of row.gaps.entries()) buckets[i] = (buckets[i] ?? 0) + n;
    if (row.maxGapMs !== undefined) maximum = Math.max(maximum ?? 0, row.maxGapMs);
  }
  const n = buckets.reduce((sum, value) => sum + value, 0);
  const upper = (f: number) => {
    if (!n) return null;
    let left = Math.ceil(n * f);
    for (const [index, count] of buckets.entries()) {
      left -= count;
      if (left <= 0) return index === 11 ? maximum : 2 ** index;
    }
    return null;
  };
  return { n, buckets, p50: upper(.5), p95: upper(.95), p99: upper(.99), max: maximum };
}

function summarize(source: string, rows: RequestRow[]) {
  const latency = ["ttftMs", "firstTextMs", "firstReasoningMs", "firstToolMs", "firstChunkMs", "headersMs",
    "durationMs", "tpotMs", "outputPerSecond", "maxGapMs", "retryWaitMs", "inputTokens", "outputTokens"] as const;
  const counters = ["inputTokens", "outputTokens", "cachedTokens", "cacheWriteTokens", "reasoningTokens", "costUsd",
    "chunks", "compactions"] as const;
  const errors = rows.filter(row => row.status === "error" || row.status === "cancelled" || row.status === "interrupted");
  const stats = Object.fromEntries(latency.map(name => [name, distribution(rows.map(row => row[name]))]));
  const totals = Object.fromEntries(counters.map(name => [name, sumKnown(rows.map(row => row[name]))]));
  return { source, ttftBasis: source === "pi" ? "sdk" : "http", n: rows.length, stats, totals, gaps: histogram(rows),
    errors: errors.length, cancelled: rows.filter(r => r.status === "cancelled").length,
    interrupted: rows.filter(r => r.status === "interrupted").length,
    failedInput: sumKnown(errors.map(r => r.inputTokens)), failedOutput: sumKnown(errors.map(r => r.outputTokens)),
    failedCost: sumKnown(errors.map(r => r.costUsd)), retries: rows.filter(r => r.retryOf).length,
    limited: rows.filter(r => r.httpStatus === 429).length, truncated: rows.filter(r => r.truncated).length,
    http: rows.filter(r => r.httpStatus !== undefined).length,
    empty: rows.filter(r => r.status === "completed" && r.stream === "events" && r.ttftMs === undefined).length,
    nonstream: rows.filter(r => r.stream === "none").length, prefix: rows.filter(r => r.stream === "prefix").length,
    waiting: rows.filter(r => r.status === "running" && r.ttftMs === undefined).length,
    running: rows.filter(r => r.status === "running").length, sealed: rows.filter(r => r.sealed).length,
    // Sample consecutive windows, never average per-window quantiles.
    trend: trend(rows) };
}

function trend(rows: RequestRow[]) {
  const size = Math.max(1, Math.ceil(rows.length / 48));
  const points = [];
  for (let i = 0; i < rows.length; i += size) {
    const slice = rows.slice(i, i + size);
    const ttft = distribution(slice.map(row => row.ttftMs));
    points.push({ at: slice[0]!.startedAt, count: slice.length, withTtft: ttft.n, ttft: ttft.p50, tail: ttft.p95, p99: ttft.p99,
      text: distribution(slice.map(row => row.firstTextMs)).p50,
      duration: distribution(slice.map(row => row.durationMs)).p50,
      tpot: distribution(slice.map(row => row.tpotMs)).p50,
      rate: distribution(slice.map(row => row.outputPerSecond)).p50,
      input: distribution(slice.map(row => row.inputTokens)).mean,
      concurrency: distribution(slice.map(row => row.concurrency)).max });
  }
  return points;
}

export function attemptIdentity(row: Row): string {
  return JSON.stringify([row.task_id, row.attempt_id]);
}

export function modelMetrics(db: TraceStore, epoch: string, query: Query, coverage: Row[], finished: boolean, attempts: Row[]) {
  const now = Date.now();
  const rows: RequestRow[] = [];
  const declared = new Map(coverage.map(info => [attemptIdentity(info), info]));
  const committed = new Map(attempts.map(record => [attemptIdentity(record), record]));
  const turns = new Map<string, RequestRow[]>();
  const piAttempts = new Set<string>();
  for (const { task, attempt, request, firstSeen } of db.requests(epoch)) {
    const { outputTokens, ttftMs, durationMs } = request;
    const timed = request.status === "completed" && durationMs !== undefined && outputTokens !== undefined;
    const key = attemptIdentity({ task_id: task, attempt_id: attempt });
    const info = declared.get(key);
    const row: RequestRow = { ...request, task, attempt, concurrency: 1, sealed: !!info?.sealed };
    const record = committed.get(key);
    if (row.source === "pi" && record) {
      piAttempts.add(key);
      if (row.sealed && info?.dropped === 0 && record.status === "completed") {
        const session = turns.get(key) ?? [];
        session.push(row);
        turns.set(key, session);
      }
    }
    if (row.status === "running") {
      if (finished || record) row.status = "interrupted";
      else row.activeMs = Math.max(0, now - firstSeen);
    }
    if (timed && outputTokens > 1 && ttftMs !== undefined && durationMs >= ttftMs && request.stream === "events")
      row.tpotMs = (durationMs - ttftMs) / (outputTokens - 1);
    if (timed && durationMs > 0) row.outputPerSecond = outputTokens * 1000 / durationMs;
    rows.push(row);
  }
  const answers = new Map<string, AnswerTiming>();
  for (const [id, session] of turns) {
    const answer = finalAnswer(session);
    if (answer) answers.set(id, answer);
  }
  const confirmed = [...answers.values()];
  const agent = { attempts: piAttempts.size, confirmed: confirmed.length, missing: piAttempts.size - confirmed.length,
    noText: confirmed.filter(answer => answer.finalTextMs === null).length,
    truncated: confirmed.filter(answer => answer.truncated).length,
    finalTextMs: distribution(confirmed.map(answer => answer.finalTextMs)) };
  rows.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const ends = rows.flatMap(row => row.durationMs !== undefined ? [row.startedAt + row.durationMs] :
    row.status === "running" ? [] : [row.startedAt]).sort((a, b) => a - b);
  let ended = 0;
  for (const [index, row] of rows.entries()) {
    while (ended < ends.length && ends[ended]! <= row.startedAt) ended++;
    row.concurrency = Math.max(1, index + 1 - ended);
  }
  const matches = rows.filter(r => (!query.task || r.task.includes(query.task)) &&
    (!query.attempt || r.attempt === query.attempt) && (!query.source || r.source === query.source) &&
    (!query.status || (query.status === "waiting" ? r.status === "running" && r.ttftMs === undefined : r.status === query.status)) &&
    (query.minInput === undefined || (r.inputTokens !== undefined && r.inputTokens >= query.minInput)) &&
    (query.maxInput === undefined || (r.inputTokens !== undefined && r.inputTokens <= query.maxInput)) &&
    (query.minConcurrency === undefined || r.concurrency >= query.minConcurrency));
  const sources = [...new Set(rows.map(row => row.source))].sort();
  const groups = sources.map(source => summarize(source, matches.filter(row => row.source === source))).filter(group => group.n);
  const sort = query.order;
  if (sort === "ttftMs" || sort === "durationMs" || sort === "maxGapMs" || sort === "inputTokens")
    matches.sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1));
  else if (sort !== "time") matches.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
  const offset = query.offset ?? 0;
  return { model: { total: rows.length, matched: matches.length, sources, groups, offset,
    items: matches.slice(offset, offset + (query.limit ?? 50)) }, agent, answers };
}
