/** Spool buffering and ingestion of traces and task outcomes. */
import { addUsage, emptyUsage } from "./token-usage.js";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { toolStats } from "./tool-metrics.js";
import { outcomeFromResult } from "./outcome.js";
import { round } from "./num.js";
import { BoundedDeque, RT } from "./runtime.js";
import { ERR_STATUS } from "./signals.js";

export const KNOWN_KINDS = new Set(["trajectory", "outcome", "summary"]);
// External producers may label a summary differently (AgentX writes kind=agentx).
const KIND_ALIASES: Record<string, string> = { agentx: "summary" };
const KNOWN_FORMAT_PREFIXES = ["atif", "agentx"];

export const TRAJECTORY_SEQ = 0;
// Values below are "not finished yet" for the purpose of background analysis.
export const RUNNING_STATUSES = new Set(["running", "started", "in_progress", "pending"]);

type Obj = Record<string, unknown>;

function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function asObject(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

export function inferSession(obj: unknown): string | null {
  const record = asObject(obj);
  if (Object.keys(record).length === 0) return null;
  const key = asObject(record.key);
  for (const name of ["session_id", "sessionId", "trajectory_id", "trajectoryId"]) {
    if (truthy(record[name])) return String(record[name]);
  }
  for (const name of ["session_id", "attemptId", "unitId", "runId"]) {
    if (truthy(key[name])) return String(key[name]);
  }
  return null;
}

export function spoolDir(): string {
  mkdirSync(RT.cfg.spool, { recursive: true });
  return RT.cfg.spool;
}

// Include files left by an earlier process. Reserve bytes before asynchronous I/O.
function reserveSpool(path: string, size: number): void {
  if (RT.st.spoolBytes === undefined) {
    RT.st.spoolBytes = 0;
    const root = spoolDir();
    for (const name of readdirSync(root)) {
      if (!/\.ndjson(?:\.failed|\.tmp)?$/u.test(name) || name === "dead-letter.ndjson") continue;
      const entry = join(root, name);
      const bytes = statSync(entry, { throwIfNoEntry: false })?.size ?? 0;
      RT.st.spoolSizes.set(entry, bytes);
      RT.st.spoolBytes += bytes;
    }
  }
  if (RT.st.spoolBytes + size > Math.max(RT.cfg.maxBody, 256 * 1024 * 1024))
    throw new Error("Tracer spool full. Reimport the local evidence after recovery.");
  RT.st.spoolBytes += size;
  RT.st.spoolSizes.set(path, size);
}

export function releaseSpool(path: string): void {
  if (RT.st.spoolBytes !== undefined) RT.st.spoolBytes -= RT.st.spoolSizes.get(path) ?? 0;
  RT.st.spoolSizes.delete(path);
}

export async function spoolWrite(session: string | null, lines: string[]): Promise<string> {
  const name = `${Date.now()}-${randomUUID().replaceAll("-", "")}.ndjson`;
  const tmp = join(spoolDir(), `${name}.tmp`);
  const final = join(spoolDir(), name);
  const body = [`${JSON.stringify({ __spool_header__: true, session })}\n`];
  for (const line of lines) body.push(`${line.replace(/\n+$/, "")}\n`);
  const data = body.join("");
  reserveSpool(final, Buffer.byteLength(data));
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(data, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, final);
  } catch (error) {
    releaseSpool(final);
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return final;
}

export function spoolRead(path: string): { session: string | null; docs: string[] } {
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  const first = lines.shift() ?? "";
  const docs: string[] = [];
  let session: string | null = null;
  let header = false;
  try {
    const parsed = JSON.parse(first) as unknown;
    const record = asObject(parsed);
    if (truthy(record.__spool_header__)) {
      header = true;
      session = record.session === null || record.session === undefined ? null : String(record.session);
    }
  } catch {
    header = false;
  }
  if (header) {
    for (const line of lines) if (line.trim()) docs.push(line);
    return { session, docs };
  }
  if (first.trim()) docs.push(first);
  for (const line of lines) if (line.trim()) docs.push(line);
  return { session: null, docs };
}

export function deadLetter(line: string, reason: string): void {
  try {
    const path = join(spoolDir(), "dead-letter.ndjson");
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= 8 * 1024 * 1024) return;
    appendFileSync(
      path,
      `${JSON.stringify({ at: Date.now() / 1000, reason, line })}\n`,
      "utf8",
    );
    RT.st.metrics.dead_letter_lines += 1;
  } catch {
    // Dead letters are best effort.
  }
}

function formatOk(format: unknown): boolean {
  const text = String(format).toLowerCase();
  return KNOWN_FORMAT_PREFIXES.some(prefix => text.startsWith(prefix));
}

export function enqueue(path: string, epoch: string | null = null): boolean {
  if (RT.st.queued.has(path)) return false;
  if (!RT.st.queue.push(path)) return false;
  RT.st.queued.add(path);
  const { promise: done, resolve: complete } = Promise.withResolvers<void>();
  RT.st.accepted.set(path, { epoch, done, complete });
  return true;
}

export function guessKind(obj: unknown): string {
  const record = asObject(obj);
  if (Object.keys(record).length === 0) return "unknown";
  if (record.kind === "outcome" || ("success" in record && ("task_id" in record || "unitId" in record))) {
    return "outcome";
  }
  const schemaVersion = String(record.schema_version ?? record.schemaVersion ?? "");
  if (schemaVersion.startsWith("ATIF") || truthy(record.steps) || truthy(record.subagent_trajectories)) {
    return "trajectory";
  }
  if (
    record.kind === "agentx" ||
    truthy(record.profiling) ||
    truthy(record.profiling_metrics) ||
    truthy(record.telemetry) ||
    truthy(record.metrics_phase)
  ) {
    return "summary";
  }
  return "unknown";
}

function trajectoryStats(data: unknown): Obj | null {
  const record = asObject(data);
  const steps = record.steps;
  if (!Array.isArray(steps)) return null;
  let errors = 0;
  let tokens = 0;
  const stepUsage = emptyUsage();
  const starts: number[] = [];
  const ends: number[] = [];
  for (const step of steps) {
    if (step === null || typeof step !== "object" || Array.isArray(step)) continue;
    const item = step as Obj;
    const invocation = asObject(asObject(item.extra).invocation);
    const status = String(invocation.status ?? item.status ?? "").toLowerCase();
    if (ERR_STATUS.has(status)) errors += 1;
    const metrics = asObject(item.metrics);
    if (metrics.prompt_tokens !== undefined || metrics.completion_tokens !== undefined)
      addUsage(stepUsage, metrics.prompt_tokens, metrics.completion_tokens, metrics.cached_tokens);
    for (const name of ["prompt_tokens", "completion_tokens"]) {
      const value = metrics[name];
      if (typeof value === "number") tokens += Math.trunc(value);
    }
    const start = invocation.start_timestamp;
    const end = invocation.end_timestamp;
    if (typeof start === "number") starts.push(start);
    if (typeof end === "number") ends.push(end);
  }
  let durationMs: number | null = null;
  if (starts.length > 0 && ends.length > 0) {
    durationMs = Math.max(0, (Math.max(...ends) - Math.min(...starts)) * 1000);
  }
  const totals = asObject(record.final_metrics);
  const totalTokens = asObject(totals.extra).total_tokens;
  if (typeof totalTokens === "number") tokens = totalTokens;
  else if (typeof totals.total_prompt_tokens === "number" && typeof totals.total_completion_tokens === "number")
    tokens = totals.total_prompt_tokens + totals.total_completion_tokens;
  const extra = asObject(record.extra);
  if (typeof extra.started_at === "string" && typeof extra.ended_at === "string") {
    const elapsed = Date.parse(extra.ended_at) - Date.parse(extra.started_at);
    if (Number.isFinite(elapsed) && elapsed >= 0) durationMs = elapsed;
  }
  return {
    task: extra.task_id, attempt: extra.attempt_id, stepUsage, completed: extra.complete === true,
    tools: toolStats(steps), usage: {
      inputTokens: totals.total_prompt_tokens, outputTokens: totals.total_completion_tokens,
      totalTokens: totalTokens ?? (typeof totals.total_prompt_tokens === "number" && typeof totals.total_completion_tokens === "number" ? tokens : undefined),
      cachedTokens: totals.total_cached_tokens, costUsd: totals.total_cost_usd,
    },
    steps: steps.length,
    errors,
    tokens,
    duration_ms: durationMs === null ? null : round(durationMs, 3),
  };
}

function store(sess: string, kind: string, seq: number | null, data: unknown, ctx: Obj = {}, eventId: string | null = null): void {
  try {
    persist(sess, kind, seq, data, ctx, eventId);
  } catch (error) {
    RT.st.metrics.db_errors += 1;
    throw error;
  }
}

function persist(sess: string, kind: string, seq: number | null, data: unknown, ctx: Obj = {}, eventId: string | null = null): void {
  if (kind === "outcome") {
    const storeRef = RT.store;
    if (storeRef !== null && storeRef !== undefined) {
      const epoch = String(ctx.epoch ?? `adhoc:${sess || "default"}`);
      if (truthy(ctx.candidate_id) || truthy(ctx.parent_id)) {
        storeRef.upsertRun(epoch, ctx.candidate_id as string | null, ctx.parent_id as string | null);
      }
      // Only committed, schema-checked records can provide the optional evidence projection.
      const { harness: _detail, harnessOutcome: _label, ...summary } = asObject(data);
      storeRef.addOutcome(epoch, summary);
    }
    return;
  }
  const epoch = String(ctx.epoch ?? "adhoc");
  const storeRef = RT.store;
  if (storeRef !== null && (truthy(ctx.candidate_id) || truthy(ctx.parent_id))) {
    storeRef.upsertRun(epoch, ctx.candidate_id as string | null, ctx.parent_id as string | null);
  }
  const stats = kind === "trajectory" ? trajectoryStats(data) : null;
  const now = Date.now() / 1000;
  let session = RT.st.sessions.get(sess);
  if (session === undefined || session.epoch !== epoch) {
    session = {
      id: sess,
      kind: kind || "unknown",
      count: 0,
      firstAt: now,
      updatedAt: now,
      epoch,
      stats: null,
      batches: new BoundedDeque(RT.cfg.maxBatches),
    };
    RT.st.sessions.set(sess, session);
  }
  if (kind && kind !== "unknown" && (session.kind === "unknown" || kind === "trajectory")) session.kind = kind;
  session.count += 1;
  session.updatedAt = now;
  session.epoch = epoch;
  if (stats !== null) session.stats = stats;
  if (!storeRef) session.batches.push({ seq, kind, data, at: now });
  if (storeRef !== null && storeRef !== undefined) {
    storeRef.write(() => {
      if (storeRef.addTrace(epoch, sess, seq, kind, data, eventId)) storeRef.touchSession(epoch, sess, kind, stats);
    });
  }
}

export function broadcast(event: unknown): void {
  const item = asObject(event);
  const cursor = ++RT.st.cursor;
  RT.st.recent.push({ cursor, ...(typeof item.epoch === "string" && { epoch: item.epoch }),
    ...(typeof item.session === "string" && { session: item.session }), ...(typeof item.kind === "string" && { kind: item.kind }) });
  const update = { ...item, cursor };
  for (const subscriber of [...RT.st.subscribers]) {
    if (!subscriber.push(update)) RT.st.metrics.sse_dropped += 1;
  }
  RT.st.metrics.broadcasts += 1;
}

/** Store result.json as an outcome keyed by runId. */
function handleResult(obj: Obj, ordinal = 0, observations?: unknown, harness = false): Obj | null {
  if (RT.store === null) return null;
  const db = RT.store;
  const outcome = outcomeFromResult(obj, observations, harness);
  if (outcome === null || !outcome.task_id) {
    RT.st.metrics.bad_lines += 1;
    deadLetter("{}", "Invalid Evaluator attempt record");
    return null;
  }
  const epoch = String(outcome.run_id);
  db.addOutcome(epoch, outcome, ordinal);
  RT.st.metrics.outcomes_accepted += 1;
  return { kind: "outcome", epoch, session: outcome.attempt_id, at: Date.now() / 1000 };
}

export async function handleDoc(sessionHint: string | null, doc: unknown): Promise<Obj | null> {
  const obj = asObject(doc);
  let explicitKind: string | null = null;
  if (typeof obj.kind === "string") explicitKind = KIND_ALIASES[obj.kind] ?? obj.kind;
  const format = obj.format;
  if (explicitKind && !KNOWN_KINDS.has(explicitKind)) {
    RT.st.metrics.unknown_kind_lines += 1;
    deadLetter(JSON.stringify(obj), `unknown kind ${JSON.stringify(explicitKind)}`);
    return null;
  }
  if (truthy(format) && !formatOk(format)) {
    RT.st.metrics.unknown_format_lines += 1;
    deadLetter(JSON.stringify(obj), `unknown format ${JSON.stringify(format)}`);
    return null;
  }
  const document = asObject(obj.data ?? obj);
  const extra = asObject(document.extra);
  if (typeof document.schema_version === "string" && document.schema_version.startsWith("ATIF-") &&
      Array.isArray(document.steps) && typeof extra.run_id === "string" && typeof document.trajectory_id === "string") {
    const epoch = String(obj.epoch ?? extra.run_id);
    const session = String(obj.session ?? document.trajectory_id);
    const db = RT.store;
    if (db) {
      const stats = trajectoryStats(document);
      const accepted = db.write(() => {
        const previous = db.trajectoryRevision(epoch, session);
        if (typeof extra.revision === "number" && previous !== null && extra.revision <= previous) return false;
        const created = db.putTrace(epoch, session, TRAJECTORY_SEQ, "trajectory", document);
        db.touchSession(epoch, session, "trajectory", stats, created);
        return true;
      });
      if (!accepted) return null;
    } else store(session, "trajectory", TRAJECTORY_SEQ, document, { epoch });
    RT.st.metrics.accepted++;
    return { session, epoch, seq: TRAJECTORY_SEQ, kind: "trajectory", at: Date.now() / 1000, text: JSON.stringify(document) };
  }
  if ("key" in obj && "executionStatus" in obj) return handleResult(obj);
  if ("resultRecord" in obj && typeof obj.ordinal === "number" && Number.isSafeInteger(obj.ordinal) && obj.ordinal >= 0)
    return handleResult(asObject(obj.resultRecord), obj.ordinal, obj.harnessObservations, obj.harnessAttempt === true);

  let session: string;
  let seq: number | null;
  let data: unknown;
  let eventId: string | null = null;
  let ctx: Obj = {};
  let kind: string;
  if ("data" in obj && ("session" in obj || "seq" in obj)) {
    session = sessionHint || String(obj.session ?? "default");
    seq = typeof obj.seq === "number" ? obj.seq : null;
    data = obj.data;
    eventId = typeof obj.event_id === "string" ? obj.event_id : null;
    ctx = {
      epoch: obj.epoch,
      candidate_id: obj.candidate_id,
      parent_id: obj.parent_id,
      task_id: obj.task_id,
    };
    kind = explicitKind ?? guessKind(data);
  } else {
    session = sessionHint || inferSession(obj) || "default";
    seq = null;
    data = obj;
    eventId = typeof obj.event_id === "string" ? obj.event_id : null;
    ctx = {
      epoch: obj.epoch,
      candidate_id: obj.candidate_id,
      parent_id: obj.parent_id,
      task_id: obj.task_id,
    };
    kind = explicitKind ?? guessKind(obj);
  }
  if (!KNOWN_KINDS.has(kind)) {
    RT.st.metrics.unknown_kind_lines += 1;
    deadLetter(JSON.stringify(obj), "Unknown document kind");
    return null;
  }
  const eventKey = eventId ? `e:${eventId}` : seq !== null ? `s:${seq}` : null;
  if (eventKey !== null) {
    const dedupe = JSON.stringify([ctx.epoch ?? null, eventKey]);
    let seen = RT.st.seen.get(session);
    if (seen === undefined) {
      seen = new Set<string>();
      RT.st.seen.set(session, seen);
    }
    if (seen.has(dedupe)) {
      RT.st.metrics.deduped += 1;
      return null;
    }
    seen.add(dedupe);
    if (seen.size > RT.cfg.maxSeen) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }
  }
  if (kind === "trajectory" && RT.cfg.sampleRate < 1 && Math.random() > RT.cfg.sampleRate) {
    RT.st.metrics.sampled_drop += 1;
    return null;
  }
  store(session, kind, seq, data, ctx, eventId);
  RT.st.metrics.accepted += 1;
  if (kind === "outcome") return null;
  return {
    session,
    kind,
    seq,
    epoch: ctx.epoch ?? null,
    at: Date.now() / 1000,
    text: JSON.stringify(data),
  };
}

export async function consumer(): Promise<void> {
  while (true) {
    const path = await RT.st.queue.shift();
    if (path === undefined) return;
    let done = false;
    try {
      const { session, docs } = spoolRead(path);
      for (const line of docs) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          RT.st.metrics.bad_lines += 1;
          deadLetter(line, "bad json");
          continue;
        }
        let event: Obj | null;
        try {
          event = await handleDoc(session, parsed);
        } catch {
          RT.st.metrics.processing_errors += 1;
          deadLetter(line, "processing error");
          continue;
        }
        if (event !== null) broadcast(event);
      }
      done = true;
    } catch {
      RT.st.metrics.processing_errors += 1;
      try {
        await rename(path, `${path}.failed`);
        done = true;
      } catch {
        done = false;
      }
    } finally {
      RT.st.queued.delete(path);
      if (done) {
        try {
          await unlink(path);
          releaseSpool(path);
        } catch {
          // Already removed.
        }
      }
      RT.st.accepted.get(path)?.complete();
      RT.st.accepted.delete(path);
      RT.st.queue.complete();
    }
  }
}

export async function spoolSweeper(): Promise<void> {
  while (!RT.st.stopping) {
    await sleep(2000);
    if (RT.st.stopping) return;
    try {
      if (RT.st.queue.size >= Math.max(1, Math.floor(RT.cfg.maxQueue / 2))) continue;
      const names = (await readdir(spoolDir())).filter(name => name.endsWith(".ndjson")).sort();
      for (const name of names) {
        if (name === "dead-letter.ndjson") continue;
        if (!enqueue(join(spoolDir(), name))) break;
      }
    } catch {
      // The spool directory may be unavailable; retry on the next sweep.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms).unref();
  });
}

export function dropLocalEpochs(epochs: string[]): void {
  for (const epoch of epochs) {
    for (const [sessionId, session] of [...RT.st.sessions]) {
      if (session.epoch === epoch) {
        RT.st.sessions.delete(sessionId);
        RT.st.seen.delete(sessionId);
      }
    }
  }
}

/** Drop epochs whose last activity is older than the retention window. */
export function purgeRetention(): string[] {
  if (RT.store === null) return [];
  if (!RT.cfg.retentionDays || RT.cfg.retentionDays <= 0) return [];
  const cutoff = Date.now() / 1000 - RT.cfg.retentionDays * 86400;
  const purged = RT.store.purgeOlderThan(cutoff);
  RT.st.metrics.retention_purged_epochs += purged.length;
  dropLocalEpochs(purged);
  return purged;
}

export async function retentionSweeper(): Promise<void> {
  while (!RT.st.stopping) {
    await sleep(RT.cfg.retentionInterval * 1000);
    if (RT.st.stopping) return;
    try {
      purgeRetention();
    } catch {
      // Retention is best effort.
    }
  }
}
