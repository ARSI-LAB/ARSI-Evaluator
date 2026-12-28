/** SQLite persistence for runs, traces, outcomes, sessions and analyses. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectLiveHarness, type HarnessPreview, type ModelRequest } from "arsi-evaluator";
import type { ObservationBatch } from "../observations.js";

const DDL = `
CREATE TABLE IF NOT EXISTS runs(
  epoch TEXT PRIMARY KEY,
  candidate_id TEXT,
  parent_id TEXT,
  fingerprint TEXT,
  config TEXT,
  artifacts TEXT,
  started_at REAL,
  finished_at REAL,
  status TEXT
);
CREATE TABLE IF NOT EXISTS traces(
  epoch TEXT,
  session TEXT,
  seq INTEGER,
  kind TEXT,
  payload TEXT,
  ingested_at REAL,
  event_id TEXT,
  PRIMARY KEY(epoch, session, seq)
);
CREATE TABLE IF NOT EXISTS sync_status(
  epoch TEXT PRIMARY KEY, incomplete INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS observation_attempts(
  epoch TEXT, task_id TEXT, attempt_id TEXT, active_since INTEGER, sealed INTEGER,
  dropped INTEGER, reduced INTEGER, updated_at INTEGER,
  PRIMARY KEY(epoch, task_id, attempt_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS model_requests(
  epoch TEXT, task_id TEXT, attempt_id TEXT, id TEXT, revision INTEGER, terminal INTEGER, payload TEXT, first_seen INTEGER,
  PRIMARY KEY(epoch, task_id, attempt_id, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS harness_evidence(
  epoch TEXT, task_id TEXT, attempt_id TEXT, payload TEXT NOT NULL,
  PRIMARY KEY(epoch, task_id, attempt_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS harness_previews(
  epoch TEXT, task_id TEXT, attempt_id TEXT, sequence INTEGER, stage TEXT, skill TEXT, bytes INTEGER, payload TEXT NOT NULL,
  PRIMARY KEY(epoch, task_id, attempt_id, sequence)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS attempt_history(
  epoch TEXT, task_id TEXT, attempt_id TEXT, ordinal INTEGER, complete INTEGER, payload TEXT,
  PRIMARY KEY(epoch, task_id, attempt_id)
);
CREATE TABLE IF NOT EXISTS outcomes(
  epoch TEXT,
  task_id TEXT,
  success INTEGER,
  reward REAL,
  latency_ms REAL,
  cost_usd REAL,
  recorded_at REAL,
  attempt_id TEXT,
  payload TEXT,
  PRIMARY KEY(epoch, task_id)
);
CREATE TABLE IF NOT EXISTS sessions(
  epoch TEXT,
  session TEXT,
  kind TEXT,
  count INTEGER,
  first_at REAL,
  updated_at REAL,
  stats TEXT,
  PRIMARY KEY(epoch, session)
);
CREATE TABLE IF NOT EXISTS feedback(
  epoch TEXT PRIMARY KEY,
  payload TEXT,
  generated_at REAL
);
CREATE TABLE IF NOT EXISTS analyses(
  epoch TEXT,
  digest_hash TEXT,
  model TEXT,
  scope TEXT NOT NULL DEFAULT 'epoch',
  payload TEXT,
  generated_at REAL,
  PRIMARY KEY(epoch, digest_hash, model, scope)
);
CREATE TABLE IF NOT EXISTS experience(
  pattern_key TEXT,
  change TEXT,
  delta TEXT,
  n_samples INTEGER,
  updated_at REAL,
  PRIMARY KEY(pattern_key, change)
);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_traces_epoch ON traces(epoch);
CREATE INDEX IF NOT EXISTS idx_outcomes_epoch ON outcomes(epoch);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_analyses_epoch ON analyses(epoch);
CREATE UNIQUE INDEX IF NOT EXISTS idx_traces_event
  ON traces(epoch, event_id) WHERE event_id IS NOT NULL;
`;

export type Row = Record<string, unknown>;
export type SqlValue = string | number | null | Uint8Array;

export function nowSeconds(): number {
  return Date.now() / 1000;
}

export function parseJson<T = unknown>(text: unknown): T | null {
  if (typeof text !== "string" || !text) return null;
  return JSON.parse(text) as T;
}

export class TraceStore {
  private readonly db: DatabaseSync;
  private auto = 0;
  // Local monotonic clocks are valid only during this Collector process.
  private readonly clocks = new Map<string, { start: number; update: number; revision: number }>();

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      const empty = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
      if (version !== 2 && !(version === 0 && empty))
        throw new Error("Unsupported Tracer database version. Select a new empty database.");
      // Recycle the WAL sooner without changing durability or forcing a checkpoint through active readers.
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=524288;");
      this.db.exec("BEGIN IMMEDIATE;" + DDL + INDEXES + "PRAGMA user_version=2; COMMIT;");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.clocks.clear();
    this.db.close();
  }

  /** Keep related writes atomic. No asynchronous work can run inside the transaction. */
  write<T extends boolean | void>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Includes writes on this connection and commits from other connections. */
  changeToken(): string {
    const writes = this.db.prepare("SELECT total_changes() AS n").get()?.n;
    const version = this.db.prepare("PRAGMA data_version").get()?.data_version;
    return String(writes) + "/" + String(version);
  }

  upsertRun(
    epoch: string,
    candidateId: string | null = null,
    parentId: string | null = null,
    fingerprint: unknown = null,
    config: Record<string, unknown> | null = null,
  ): void {
    const fp = fingerprint === null ? null : JSON.stringify(fingerprint);
    const cfg = config !== null && typeof config === "object" ? JSON.stringify(config) : null;
    this.db
      .prepare(
        "INSERT INTO runs(epoch,candidate_id,parent_id,fingerprint,config,started_at,status) " +
          "VALUES(?,?,?,?,?,?,'running') " +
          "ON CONFLICT(epoch) DO UPDATE SET " +
          "candidate_id=COALESCE(excluded.candidate_id,candidate_id)," +
          "parent_id=COALESCE(excluded.parent_id,parent_id)," +
          "fingerprint=COALESCE(excluded.fingerprint,fingerprint)," +
          "config=COALESCE(excluded.config,config)",
      )
      .run(epoch, candidateId, parentId, fp, cfg, nowSeconds());
  }

  /** A resumed evaluator, unlike a metadata edit or import, can reopen a finished run. */
  resumeRun(epoch: string): void {
    this.db.prepare("UPDATE runs SET status='running',finished_at=NULL WHERE epoch=? AND (status IS NOT 'running' OR finished_at IS NOT NULL)").run(epoch);
  }

  /** Overwrite parent_id directly: COALESCE in upsertRun can only fill, never clear, so unlinking needs this. */
  setParent(epoch: string, parentId: string | null): void {
    this.db.prepare("UPDATE runs SET parent_id=? WHERE epoch=?").run(parentId, epoch);
  }

  /** Record where deterministic results were written so the panel can show the saved location. */
  setArtifacts(epoch: string, artifacts: unknown): void {
    this.db.prepare("UPDATE runs SET artifacts=? WHERE epoch=?").run(JSON.stringify(artifacts), epoch);
  }

  syncIncomplete(epoch: string): boolean {
    return !!this.db.prepare("SELECT incomplete FROM sync_status WHERE epoch=?").get(epoch)?.incomplete;
  }

  finishRun(epoch: string, incomplete = false): Row | null {
    this.write(() => {
      this.db.prepare("INSERT INTO sync_status VALUES(?,?) ON CONFLICT(epoch) DO UPDATE SET " +
        "incomplete=excluded.incomplete WHERE incomplete<>excluded.incomplete").run(epoch, Number(incomplete));
      this.db.prepare("INSERT INTO runs(epoch,finished_at,status) VALUES(?,?,'finished') " +
        "ON CONFLICT(epoch) DO UPDATE SET status='finished',finished_at=COALESCE(runs.finished_at,excluded.finished_at) " +
        "WHERE status IS NOT 'finished' OR finished_at IS NULL").run(epoch, nowSeconds());
    });
    return this.getRun(epoch);
  }

  getRun(epoch: string): Row | null {
    return (this.db.prepare("SELECT * FROM runs WHERE epoch=?").get(epoch) as Row | undefined) ?? null;
  }

  findRunByCandidate(candidateId: string, excludeEpoch?: string | null): Row | null {
    let sql = "SELECT * FROM runs WHERE candidate_id=?";
    const args: SqlValue[] = [candidateId];
    if (excludeEpoch) {
      sql += " AND epoch<>?";
      args.push(excludeEpoch);
    }
    sql += " ORDER BY COALESCE(finished_at,started_at) DESC LIMIT 1";
    return (this.db.prepare(sql).get(...args) as Row | undefined) ?? null;
  }

  addTrace(epoch: string, session: string, seq: number | null, kind: string, payload: unknown, eventId: string | null = null): boolean {
    if (seq === null) {
      this.auto += 1;
      seq = Math.trunc(nowSeconds() * 1000) * 1000 + (this.auto % 1000);
    }
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO traces(epoch,session,seq,kind,payload,ingested_at,event_id) " +
          "VALUES(?,?,?,?,?,?,?)",
      )
      .run(epoch, session, Math.trunc(seq), kind, JSON.stringify(payload), nowSeconds(), eventId);
    return Number(result.changes) > 0;
  }

  /**
   * Write or overwrite a rebuilt trace; returns whether it was inserted for the first time.
   *
   * A newer ATIF revision replaces the previous checkpoint for the same attempt.
   */
  putTrace(epoch: string, session: string, seq: number, kind: string, payload: unknown): boolean {
    const exists =
      this.db.prepare("SELECT 1 FROM traces WHERE epoch=? AND session=? AND seq=?").get(epoch, session, Math.trunc(seq)) !== undefined;
    this.db
      .prepare(
        "INSERT INTO traces(epoch,session,seq,kind,payload,ingested_at,event_id) " +
          "VALUES(?,?,?,?,?,?,NULL) " +
          "ON CONFLICT(epoch,session,seq) DO UPDATE SET " +
          "kind=excluded.kind, payload=excluded.payload, ingested_at=excluded.ingested_at",
      )
      .run(epoch, session, Math.trunc(seq), kind, JSON.stringify(payload), nowSeconds());
    return !exists;
  }

  trajectoryRevision(epoch: string, session: string): number | null {
    const row = this.db.prepare("SELECT json_extract(payload,'$.extra.revision') AS revision FROM traces WHERE epoch=? AND session=? AND seq=0")
      .get(epoch, session);
    return typeof row?.revision === "number" ? row.revision : null;
  }

  touchSession(
    epoch: string,
    session: string,
    kind: string | null,
    stats: unknown = null,
    bump = true,
  ): void {
    const statsJson = stats === null ? null : JSON.stringify(stats);
    const now = nowSeconds();
    const increment = bump ? 1 : 0;
    this.db
      .prepare(
        "INSERT INTO sessions(epoch,session,kind,count,first_at,updated_at,stats) " +
          "VALUES(?,?,?,?,?,?,?) " +
          "ON CONFLICT(epoch,session) DO UPDATE SET " +
          "kind=CASE " +
          "  WHEN excluded.kind='trajectory' THEN 'trajectory' " +
          "  WHEN sessions.kind IS NULL OR sessions.kind='unknown' THEN excluded.kind " +
          "  ELSE sessions.kind END, " +
          "count=sessions.count+?, " +
          "updated_at=excluded.updated_at, " +
          "stats=COALESCE(excluded.stats, sessions.stats)",
      )
      .run(epoch, session, kind || "unknown", 1, now, now, statsJson, increment);
  }

  listSessions(epoch?: string | null): Row[] {
    let sql = "SELECT epoch,session,kind,count,first_at,updated_at,stats FROM sessions";
    const args: SqlValue[] = [];
    if (epoch) {
      sql += " WHERE epoch=?";
      args.push(epoch);
    }
    sql += " ORDER BY updated_at DESC";
    const rows = this.db.prepare(sql).all(...args) as Row[];
    return rows.map(sessionRow);
  }

  getSession(epoch: string, session: string): Row | null {
    const row = this.db
      .prepare(
        "SELECT epoch,session,kind,count,first_at,updated_at,stats " +
          "FROM sessions WHERE epoch=? AND session=?",
      )
      .get(epoch, session) as Row | undefined;
    return row === undefined ? null : sessionRow(row);
  }

  latestSessionEpoch(session: string): string | null {
    const row = this.db
      .prepare("SELECT epoch FROM sessions WHERE session=? ORDER BY updated_at DESC LIMIT 1")
      .get(session) as Row | undefined;
    return row === undefined ? null : String(row.epoch);
  }

  deleteSession(session: string, epoch?: string | null): void {
    if (epoch) {
      this.db.prepare("DELETE FROM sessions WHERE session=? AND epoch=?").run(session, epoch);
    } else {
      this.db.prepare("DELETE FROM sessions WHERE session=?").run(session);
    }
  }

  /** Reconcile the exact sealed set without rewriting identical terminal previews. */
  observe(batches: ObservationBatch[]): Set<string> {
    const changed = new Set<string>();
    const lookup = this.db.prepare("SELECT a.*,r.status FROM observation_attempts a LEFT JOIN runs r USING(epoch) " +
      "WHERE a.epoch=? AND a.task_id=? AND a.attempt_id=?");
    const save = this.db.prepare(
      "INSERT INTO observation_attempts VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(epoch,task_id,attempt_id) DO UPDATE SET " +
      "active_since=coalesce(active_since,excluded.active_since),sealed=excluded.sealed,dropped=excluded.dropped," +
      "reduced=excluded.reduced,updated_at=excluded.updated_at");
    const prune = this.db.prepare("DELETE FROM model_requests WHERE epoch=? AND task_id=? AND attempt_id=? " +
      "AND id NOT IN (SELECT value FROM json_each(?))");
    const put = this.db.prepare(
      "INSERT INTO model_requests VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(epoch,task_id,attempt_id,id) DO UPDATE SET " +
      "revision=excluded.revision,terminal=excluded.terminal,payload=excluded.payload " +
      "WHERE CASE WHEN ? THEN payload IS NOT excluded.payload ELSE terminal=0 AND excluded.revision>revision END");
    this.write(() => {
      for (const batch of batches) {
        const { runId, unitId, attemptId } = batch.key;
        const args = [runId, unitId, attemptId];
        const prior = lookup.get(...args);
        if (!batch.sealed && prior?.sealed) continue;
        const sealed = Number(batch.sealed);
        const now = Date.now();
        let updated = batch.previews ? this.savePreviews(runId, unitId, attemptId, batch.previews) : false;
        if (batch.sealed && prior)
          updated = !!prune.run(...args, JSON.stringify(batch.requests.map(request => request.id))).changes;
        for (const request of batch.requests) {
          const result = put.run(...args, request.id, request.revision, Number(request.status !== "running"),
            JSON.stringify(request), now, sealed);
          if (!result.changes) continue;
          updated = true;
          const id = JSON.stringify([...args, request.id]);
          if (request.status !== "running") this.clocks.delete(id);
          else {
            const t = performance.now();
            const start = this.clocks.get(id)?.start ?? t;
            if (this.clocks.size >= 16384) this.clocks.delete(this.clocks.keys().next().value ?? "");
            this.clocks.set(id, { start, update: t, revision: request.revision });
          }
        }
        // Running epochs are exempt from retention. Standalone and late batches still need a fresh activity time.
        if (!prior || prior.sealed !== sealed || prior.dropped !== batch.dropped || prior.reduced !== batch.reduced ||
            (prior.active_since === null && batch.activeSince !== undefined) || (updated && prior.status !== "running")) {
          save.run(...args, batch.activeSince ?? null, sealed, batch.dropped, batch.reduced, now);
          updated = true;
        }
        if (updated) changed.add(runId);
      }
    });
    return changed;
  }

  private savePreviews(epoch: string, task: string, attempt: string, changes: HarnessPreview[]): boolean {
    const args = [epoch, task, attempt];
    const committed = this.db.prepare("SELECT 1 FROM harness_evidence WHERE epoch=? AND task_id=? AND attempt_id=? " +
      "UNION ALL SELECT 1 FROM attempt_history WHERE epoch=? AND task_id=? AND attempt_id=? " +
      "UNION ALL SELECT 1 FROM outcomes WHERE epoch=? AND task_id=? AND attempt_id=? LIMIT 1");
    if (committed.get(...args, ...args, ...args)) return false;
    const prior = this.db.prepare("SELECT SUM(bytes) AS total FROM harness_previews WHERE epoch=? AND task_id=? AND attempt_id=?").get(...args);
    let bytes = Number(prior?.total ?? 0), changed = false;
    const save = this.db.prepare("INSERT OR IGNORE INTO harness_previews VALUES(?,?,?,?,?,?,?,?)");
    for (const change of changes) {
      const text = JSON.stringify(change), size = Buffer.byteLength(text);
      if (bytes + size > 512 * 1024) continue;
      const stage = change.kind === "stage" ? change.stage : null;
      const skill = change.kind === "event" && change.event.kind === "resource" && change.event.type === "skill"
        ? change.event.name : null;
      if (save.run(...args, change.sequence, stage, skill, size, text).changes) {
        bytes += size;
        changed = true;
      }
    }
    return changed;
  }

  observationAttempts(epoch: string): Row[] {
    return this.db.prepare("SELECT * FROM observation_attempts WHERE epoch=?").all(epoch);
  }

  *requests(epoch: string, attemptId?: string) {
    const query = this.db.prepare("SELECT task_id,attempt_id,payload,first_seen FROM model_requests WHERE epoch=?" +
      (attemptId ? " AND attempt_id=?" : ""));
    for (const entry of query.iterate(epoch, ...(attemptId ? [attemptId] : []))) {
      const request = parseJson<ModelRequest>(entry.payload);
      if (!request) continue;
      const clock = request.status === "running" ? this.clocks.get(JSON.stringify([epoch, entry.task_id, entry.attempt_id, request.id])) : undefined;
      yield { task: String(entry.task_id), attempt: String(entry.attempt_id), request, firstSeen: Number(entry.first_seen),
        clock: clock?.revision === request.revision ? clock : undefined };
    }
  }

  listAttempts(epoch: string): Row[] {
    const history = this.db.prepare("SELECT payload,ordinal FROM attempt_history WHERE epoch=? ORDER BY task_id,ordinal").all(epoch);
    const attempts: Row[] = history.map(row => ({ ...parseJson<Row>(row.payload), ordinal: row.ordinal }));
    const units = new Set(attempts.map(item => item.task_id));
    for (const item of this.listOutcomes(epoch)) if (!units.has(item.task_id)) attempts.push(item);
    return attempts;
  }

  addOutcome(epoch: string, data: Record<string, unknown>, ordinal = 0): void {
    this.write(() => { this.saveOutcome(epoch, data, ordinal); });
  }

  private saveOutcome(epoch: string, data: Record<string, unknown>, ordinal: number): void {
    const unitId = String(data.task_id ?? data.unitId ?? "");
    // One optional projection per attempt. Metric refreshes never parse prompts or resource arrays.
    const { harness, ...summary } = data;
    if (data.attempt_id) this.db.prepare("DELETE FROM harness_previews WHERE epoch=? AND task_id=? AND attempt_id=?")
      .run(epoch, unitId, String(data.attempt_id));
    if (data.attempt_id && harness && typeof harness === "object" && "outcome" in harness) {
      this.db.prepare("INSERT INTO harness_evidence VALUES(?,?,?,?) ON CONFLICT(epoch,task_id,attempt_id) DO UPDATE SET " +
        "payload=excluded.payload WHERE payload IS NOT excluded.payload")
        .run(epoch, unitId, String(data.attempt_id), JSON.stringify(harness));
      summary.harnessOutcome = harness.outcome;
    }
    const payload = JSON.stringify(summary);
    if (data.attempt_id && ordinal > 0) {
      const id = String(data.attempt_id);
      const prior = this.db.prepare("SELECT attempt_id,ordinal,complete,json_extract(payload,'$.status') AS status FROM attempt_history " +
        "WHERE epoch=? AND task_id=? AND (attempt_id=? OR ordinal=? OR complete=1 OR ?=1)").all(epoch, unitId, id, ordinal, Number(!!data.complete));
      for (const row of prior) {
        if (row.attempt_id === id) {
          if (row.ordinal !== ordinal) throw new Error("Attempt allocation changed");
        } else if (row.ordinal === ordinal || (row.complete && data.complete) ||
            (row.complete && Number(row.ordinal) < ordinal && data.status !== "cancelled") ||
            (data.complete && Number(row.ordinal) > ordinal && row.status !== "cancelled"))
          throw new Error("Conflicting attempt allocation");
      }
      this.db.prepare("INSERT INTO attempt_history VALUES(?,?,?,?,?,?) ON CONFLICT(epoch,task_id,attempt_id) DO UPDATE SET " +
        "complete=excluded.complete,payload=excluded.payload WHERE payload IS NOT excluded.payload")
        .run(epoch, unitId, id, ordinal, Number(!!data.complete), payload);
      const selected = this.db.prepare("SELECT attempt_id FROM attempt_history WHERE epoch=? AND task_id=? " +
        "ORDER BY complete DESC,ordinal DESC LIMIT 1").get(epoch, unitId);
      if (selected?.attempt_id !== id) return;
    }
    this.db
      .prepare(
        "INSERT INTO outcomes(epoch,task_id,success,reward,latency_ms,cost_usd," +
          "recorded_at,attempt_id,payload) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(epoch,task_id) DO UPDATE SET " +
          "success=excluded.success,reward=excluded.reward,latency_ms=excluded.latency_ms,cost_usd=excluded.cost_usd," +
          "recorded_at=excluded.recorded_at,attempt_id=excluded.attempt_id,payload=excluded.payload " +
          "WHERE payload IS NOT excluded.payload",
      )
      .run(
        epoch,
        unitId,
        data.success == null ? null : data.success ? 1 : 0,
        (data.reward ?? null) as SqlValue,
        (data.latency_ms ?? data.latencyMs ?? null) as SqlValue,
        (data.cost_usd ?? data.costUsd ?? null) as SqlValue,
        nowSeconds(),
        String(data.attempt_id ?? ""),
        payload,
      );
  }

  harnessEvidence(epoch: string, task: string, attempt: string): Row | null {
    const row = this.db.prepare("SELECT payload FROM harness_evidence WHERE epoch=? AND task_id=? AND attempt_id=?")
      .get(epoch, task, attempt);
    if (row) return parseJson<Row>(row.payload);
    const changes = this.db.prepare("SELECT payload FROM harness_previews WHERE epoch=? AND task_id=? AND attempt_id=? ORDER BY sequence")
      .all(epoch, task, attempt).flatMap(entry => parseJson<HarnessPreview>(entry.payload) ?? []);
    return changes.length ? projectLiveHarness({ runId: epoch, unitId: task, attemptId: attempt }, changes) : null;
  }

  /** Keep full prompts and event arrays off the trajectory navigation request. */
  attemptLabels(epoch: string, includeEvidence = false) {
    const rows = this.db.prepare("SELECT task_id,attempt_id FROM outcomes WHERE epoch=?").all(epoch);
    const selected = new Map<unknown, unknown>(rows.map(row => [row.task_id, row.attempt_id]));
    const labels: Row[] = this.listAttempts(epoch).map(({ task_id, attempt_id, success, reward, harnessOutcome, harnessSkills, assessment, status, ordinal }) => ({
      task_id, attempt_id, success, reward, assessment, status, ordinal, selected: selected.get(task_id) === attempt_id,
      ...(Array.isArray(harnessSkills) && { skills: harnessSkills }),
      ...(typeof harnessOutcome === "string" && { outcome: harnessOutcome,
        ...(includeEvidence && { harness: this.harnessEvidence(epoch, String(task_id), String(attempt_id)) }) }),
    }));
    const open = this.db.prepare("SELECT task_id,attempt_id,sequence,stage,skill FROM harness_previews " +
      "WHERE epoch=? ORDER BY task_id,attempt_id,sequence").iterate(epoch);
    const finished = this.getRun(epoch)?.status === "finished";
    let current: Row | undefined;
    let skills = new Set<string>();
    for (const item of open) {
      if (!current || current.task_id !== item.task_id || current.attempt_id !== item.attempt_id) {
        skills = new Set();
        current = { task_id: item.task_id, attempt_id: item.attempt_id, live: true, selected: false,
          revision: 0, stage: "preparing", ...(finished && { outcome: "unavailable" }),
          ...(includeEvidence && { harness: this.harnessEvidence(epoch, String(item.task_id), String(item.attempt_id)) }) };
        labels.push(current);
      }
      current.revision = Number(current.revision) + 1;
      if (item.stage) current.stage = item.stage;
      if (typeof item.skill === "string" && !skills.has(item.skill)) {
        skills.add(item.skill);
        current.skills = [...skills];
      }
    }
    return labels;
  }

  /** Find an outcome by attempt to attach scoring details to trajectory-level analysis. */
  getOutcome(epoch: string, attemptId: string | null): Record<string, unknown> | null {
    if (!attemptId) return null;
    const row = this.db
      .prepare("SELECT payload FROM attempt_history WHERE epoch=? AND attempt_id=? UNION ALL " +
        "SELECT payload FROM outcomes WHERE epoch=? AND attempt_id=? LIMIT 1")
      .get(epoch, String(attemptId), epoch, String(attemptId)) as Row | undefined;
    return row === undefined ? null : (parseJson<Record<string, unknown>>(row.payload) ?? null);
  }

  listTraces(epoch: string, session?: string | null, limit?: number | null, offset = 0): Row[] {
    let sql = "SELECT session,seq,kind,payload FROM traces WHERE epoch=?";
    const args: SqlValue[] = [epoch];
    if (session) {
      sql += " AND session=?";
      args.push(session);
    }
    sql += " ORDER BY ingested_at,seq";
    if (limit !== undefined && limit !== null) {
      sql += " LIMIT ? OFFSET ?";
      args.push(Math.trunc(limit), Math.trunc(offset));
    }
    const rows = this.db.prepare(sql).all(...args) as Row[];
    return rows.map(row => ({
      session: row.session,
      seq: row.seq,
      kind: row.kind,
      payload: JSON.parse(String(row.payload)) as unknown,
    }));
  }

  replayTraces(session?: string | null, epoch?: string | null, limit = 2000, summaries = false, changed?: string[]): Row[] {
    let sql = "SELECT epoch,session,seq,kind,payload FROM traces";
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (epoch) {
      where.push("epoch=?");
      args.push(epoch);
    }
    if (session) {
      where.push("session=?");
      args.push(session);
    }
    if (summaries) where.push("kind='summary'");
    if (changed) {
      if (!changed.length) return [];
      where.push("session IN (" + changed.map(() => "?").join(",") + ")");
      args.push(...changed);
    }
    if (where.length > 0) sql += " WHERE " + where.join(" AND ");
    sql += " ORDER BY ingested_at DESC, seq DESC LIMIT ?";
    args.push(Math.trunc(limit));
    // Bound replay by bytes as well as row count. Larger sessions stay
    // addressable through the individual session query.
    const rows: Row[] = [];
    let bytes = 0;
    for (const row of this.db.prepare(sql).iterate(...args)) {
      const size = Buffer.byteLength(String(row.payload));
      if (size > 16 * 1024 * 1024) continue;
      if (bytes + size > 16 * 1024 * 1024) break;
      bytes += size;
      rows.push(row);
    }
    return rows.reverse().map(row => ({
      epoch: row.epoch,
      session: row.session,
      seq: row.seq,
      kind: row.kind,
      payload: JSON.parse(String(row.payload)) as unknown,
    }));
  }

  countTraces(epoch: string, session?: string | null): number {
    let sql = "SELECT COUNT(*) FROM traces WHERE epoch=?";
    const args: SqlValue[] = [epoch];
    if (session) {
      sql += " AND session=?";
      args.push(session);
    }
    const row = this.db.prepare(sql).get(...args) as Row;
    return Number(Object.values(row)[0]);
  }

  listOutcomes(epoch: string): Row[] {
    const rows = this.db.prepare("SELECT * FROM outcomes WHERE epoch=?").all(epoch) as Row[];
    return rows.map(row => {
      const item: Row = { ...row };
      const raw = item.payload;
      delete item.payload;
      const data = parseJson<Record<string, unknown>>(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid stored outcome");
      return { ...data, ...item };
    });
  }

  saveFeedback(epoch: string, payload: unknown): void {
    this.db
      .prepare(
        "INSERT INTO feedback(epoch,payload,generated_at) VALUES(?,?,?) " +
          "ON CONFLICT(epoch) DO UPDATE SET payload=excluded.payload,generated_at=excluded.generated_at",
      )
      .run(epoch, JSON.stringify(payload), nowSeconds());
  }

  getFeedback(epoch: string): unknown {
    const row = this.db.prepare("SELECT payload FROM feedback WHERE epoch=?").get(epoch) as Row | undefined;
    return row === undefined ? null : (parseJson(row.payload) ?? null);
  }

  /** Store an LLM analysis keyed by input digest, model and scope. */
  saveAnalysis(epoch: string, digestHash: string, model: string, payload: unknown, scope = "epoch"): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO analyses(epoch,digest_hash,model,scope,payload," +
          "generated_at) VALUES(?,?,?,?,?,?)",
      )
      .run(epoch, digestHash, model, scope, JSON.stringify(payload), nowSeconds());
  }

  getAnalysis(epoch: string, digestHash: string, model: string, scope = "epoch"): unknown {
    const row = this.db
      .prepare("SELECT payload FROM analyses WHERE epoch=? AND digest_hash=? AND model=? AND scope=?")
      .get(epoch, digestHash, model, scope) as Row | undefined;
    return row === undefined ? null : (parseJson(row.payload) ?? null);
  }

  getLatestAnalysis(epoch: string, scope = "epoch"): unknown {
    const row = this.db
      .prepare(
        "SELECT payload FROM analyses WHERE epoch=? AND scope=? " +
          "ORDER BY generated_at DESC LIMIT 1",
      )
      .get(epoch, scope) as Row | undefined;
    return row === undefined ? null : (parseJson(row.payload) ?? null);
  }

  latestEpoch(): string | null {
    const rows = this.listEpochs();
    return rows.length > 0 ? String(rows[0]!.epoch) : null;
  }

  listEpochs(): Row[] {
    return this.db
      .prepare(
        "WITH epochs AS (" +
          "  SELECT epoch FROM runs" +
          "  UNION SELECT epoch FROM traces" +
          "  UNION SELECT epoch FROM outcomes" +
          "  UNION SELECT epoch FROM observation_attempts" +
          ") " +
          "SELECT e.epoch,r.candidate_id,r.parent_id,r.started_at," +
          "COALESCE(r.status,'unknown') AS status,r.finished_at," +
          "(SELECT COUNT(*) FROM traces t WHERE t.epoch=e.epoch) AS traces," +
          "(SELECT COUNT(*) FROM outcomes o WHERE o.epoch=e.epoch) AS outcomes," +
          "COALESCE(r.started_at," +
          "  (SELECT MAX(ingested_at) FROM traces t WHERE t.epoch=e.epoch)," +
          "  (SELECT MAX(recorded_at) FROM outcomes o WHERE o.epoch=e.epoch)," +
          "  (SELECT MAX(updated_at) FROM observation_attempts a WHERE a.epoch=e.epoch)/1000.0,0) AS last_at " +
          "FROM epochs e LEFT JOIN runs r ON r.epoch=e.epoch " +
          "ORDER BY last_at DESC",
      )
      .all() as Row[];
  }

  deleteEpoch(epoch: string): boolean {
    for (const table of ["traces", "outcomes", "sessions", "feedback", "analyses", "sync_status", "model_requests", "observation_attempts", "attempt_history", "harness_evidence", "harness_previews"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE epoch=?`).run(epoch);
    }
    this.db.prepare("DELETE FROM runs WHERE epoch=?").run(epoch);
    return true;
  }

  /** Return epochs whose last activity is older than cutoffTs; epochs still running are never stale. */
  staleEpochs(cutoffTs: number): string[] {
    const rows = this.db
      .prepare(
        "WITH epochs AS (" +
          "  SELECT epoch FROM runs" +
          "  UNION SELECT epoch FROM traces" +
          "  UNION SELECT epoch FROM outcomes" +
          "  UNION SELECT epoch FROM observation_attempts" +
          ") " +
          "SELECT e.epoch, COALESCE(r.status,'unknown') AS status, " +
          "MAX(COALESCE(r.finished_at,0)," +
          "  COALESCE((SELECT MAX(ingested_at) FROM traces t WHERE t.epoch=e.epoch),0)," +
          "  COALESCE((SELECT MAX(recorded_at) FROM outcomes o WHERE o.epoch=e.epoch),0)," +
          "  COALESCE((SELECT MAX(updated_at) FROM observation_attempts a WHERE a.epoch=e.epoch)/1000.0,0)," +
          "  COALESCE(r.started_at,0)) AS last_at " +
          "FROM epochs e LEFT JOIN runs r ON r.epoch=e.epoch",
      )
      .all() as Row[];
    return rows
      .filter(row => Number(row.last_at) < cutoffTs && row.status !== "running")
      .map(row => String(row.epoch));
  }

  purgeOlderThan(cutoffTs: number): string[] {
    const epochs = this.staleEpochs(cutoffTs);
    for (const epoch of epochs) this.deleteEpoch(epoch);
    return epochs;
  }

  purge(vacuum = true): boolean {
    for (const table of ["traces", "outcomes", "sessions", "feedback", "runs", "experience", "analyses", "sync_status", "model_requests", "observation_attempts", "attempt_history", "harness_evidence", "harness_previews"]) {
      this.db.exec(`DELETE FROM ${table}`);
    }
    if (vacuum) this.db.exec("VACUUM");
    return true;
  }
}

function sessionRow(row: Row): Row {
  const item: Row = { ...row };
  item.stats = typeof item.stats === "string" && item.stats ? (JSON.parse(item.stats) as unknown) : null;
  return item;
}
