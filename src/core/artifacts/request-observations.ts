import { createHash, randomUUID } from "node:crypto";
import { link, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { AttemptKey, FileManifest } from "../contracts/result.js";
import type { ModelObserver, ModelRequest, RequestObservations } from "../contracts/observations.js";

export const OBSERVATION_KIND = "runtime-observations";
// Safety bounds, not a throughput target. Leave room for the header and footer counters.
export const OBSERVATION_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS = 4096;
const INLINE_FORMAT = "jsonl+deflate-raw+base64";
const INLINE_LIMIT = 4096;
const INLINE_BASE64_LIMIT = 2048;
// Only bound optional staging. The exclusive link and inventory publication
// must be ordered with commit and are never run by a detached writer.
const STAGING_TIMEOUT_MS = 250;
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const durations = new Set(["agentOffsetMs", "retryWaitMs", "headersMs", "firstChunkMs", "firstReasoningMs", "firstTextMs",
  "firstToolMs", "ttftMs", "lastOutputMs", "durationMs", "maxGapMs", "maxGapAtMs", "costUsd"]);
const counts = new Set(["piTurn", "chunks", "inputTokens", "outputTokens", "cachedTokens", "cacheWriteTokens",
  "reasoningTokens", "compactions"]);
const fields = new Set(["id", "revision", "source", "startedAt", "status", "stream", "retryOf", "gaps", "truncated", "httpStatus", "answerCandidate"]);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const id = (v: unknown) => typeof v === "string" && idPattern.test(v);

/** Only scalar timing, IDs and counters may cross the diagnostic channel. */
export function isModelRequest(v: unknown): v is ModelRequest {
  if (!object(v) || !id(v.id) || !count(v.revision) || v.revision === 0 ||
      !count(v.startedAt) || v.startedAt > 8_640_000_000_000_000 ||
      (v.source !== "pi" && v.source !== "relay") ||
      typeof v.status !== "string" || !["running", "completed", "error", "cancelled", "interrupted"].includes(v.status) ||
      typeof v.stream !== "string" || !["events", "prefix", "none", "unknown"].includes(v.stream)) return false;
  for (const [k, x] of Object.entries(v)) {
    if (durations.has(k)) {
      if (typeof x !== "number" || !Number.isFinite(x) || x < 0) return false;
    } else if (counts.has(k)) {
      if (!count(x)) return false;
    } else if (!fields.has(k)) return false;
  }
  if (v.retryOf !== undefined && !id(v.retryOf)) return false;
  if (v.piTurn !== undefined || v.agentOffsetMs !== undefined) {
    if (v.source !== "pi" || v.stream !== "events" || !count(v.piTurn) || !v.piTurn ||
        typeof v.agentOffsetMs !== "number" || (v.piTurn === 1 && v.agentOffsetMs !== 0)) return false;
  }
  if (v.answerCandidate !== undefined && (v.answerCandidate !== true || v.piTurn === undefined ||
      v.status !== "completed" || v.firstToolMs !== undefined || v.durationMs === undefined)) return false;
  if (v.truncated !== undefined && typeof v.truncated !== "boolean") return false;
  if (v.httpStatus !== undefined && (!count(v.httpStatus) || v.httpStatus < 100 || v.httpStatus > 599)) return false;
  if (v.gaps !== undefined && (!Array.isArray(v.gaps) || v.gaps.length !== 12 || !v.gaps.every(count))) return false;
  const first = [v.firstReasoningMs, v.firstTextMs, v.firstToolMs].filter((x): x is number => typeof x === "number");
  if (v.ttftMs !== (first.length ? Math.min(...first) : undefined)) return false;
  if (v.ttftMs !== undefined && (v.stream === "none" || v.stream === "unknown")) return false;
  if (v.stream !== "events" && [v.chunks, v.gaps, v.lastOutputMs, v.maxGapMs, v.maxGapAtMs].some(x => x !== undefined)) return false;
  if (v.gaps && (!count(v.chunks) || v.gaps.reduce((a: number, b: number) => a + b, 0) !== v.chunks - 1)) return false;
  const duration = v.durationMs;
  if (typeof duration === "number" && [...first, v.firstChunkMs, v.headersMs, v.lastOutputMs].some(x =>
    typeof x === "number" && x > duration)) return false;
  if (typeof v.firstChunkMs === "number" && typeof v.ttftMs === "number" && v.firstChunkMs > v.ttftMs) return false;
  return true;
}

export function parseObservations(text: string, key?: AttemptKey): RequestObservations {
  if (Buffer.byteLength(text) > OBSERVATION_BYTES) throw new Error("Observation evidence too large");
  const lines = text.trimEnd().split("\n");
  const header: unknown = JSON.parse(lines.shift() ?? "");
  if (!object(header) || header.schemaVersion !== 1 || !object(header.key) ||
      !count(header.dropped) || !count(header.reduced) || lines.length > MAX_REQUESTS)
    throw new Error("Invalid observation header");
  const { runId, unitId, attemptId } = header.key;
  if (typeof runId !== "string" || !runId || typeof unitId !== "string" || !unitId ||
      typeof attemptId !== "string" || !attemptId ||
      (key && (runId !== key.runId || unitId !== key.unitId || attemptId !== key.attemptId)))
    throw new Error("Observation identity mismatch");
  const ids = new Set<string>();
  const requests = lines.map(line => {
    const request: unknown = JSON.parse(line);
    if (!isModelRequest(request) || request.status === "running" || ids.has(request.id))
      throw new Error("Invalid or duplicate observation");
    ids.add(request.id);
    return request;
  });
  return { schemaVersion: 1, key: { runId, unitId, attemptId }, dropped: header.dropped, reduced: header.reduced, requests };
}

/** Verify the compressed inventory entry before expanding a bounded JSONL stream. */
export function inlineObservationText(value: unknown): string {
  if (!object(value) || Object.keys(value).length !== 4 || value.format !== INLINE_FORMAT ||
      typeof value.data !== "string" || value.data.length > INLINE_BASE64_LIMIT || !count(value.size) || !value.size)
    throw new Error("Invalid inline observation evidence");
  const bytes = Buffer.from(value.data, "base64");
  if (bytes.length !== value.size || bytes.toString("base64") !== value.data ||
      createHash("sha256").update(bytes).digest("hex") !== value.sha256)
    throw new Error("Inline observation size or checksum mismatch");
  return inflateRawSync(bytes, { maxOutputLength: INLINE_LIMIT }).toString("utf8");
}

// Keep both CPU and the metadata read path bounded. A small local inventory
// can share its existing allocation, even when the filesystem cannot pack files.
function tryInline(files: FileManifest, data: Buffer): boolean {
  if (data.length > INLINE_LIMIT || files.files.length + files.missing.length > 16) return false;
  const bytes = deflateRawSync(data, { level: 1 });
  const body = bytes.toString("base64");
  if (body.length > INLINE_BASE64_LIMIT) return false;
  const entry = { format: INLINE_FORMAT, size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), data: body } as const;
  // LocalRunStore writes two-space JSON and a trailing newline.
  if (Buffer.byteLength(JSON.stringify({ ...files, inlineObservations: entry }, null, 2)) + 1 > INLINE_LIMIT) return false;
  files.inlineObservations = entry;
  return true;
}

/** Shared by the active attempts in one local engine. All record fields have bounded size. */
export class RequestBudget {
  private retained = 0;
  private pendingWrites = 0;

  constructor(private readonly limit = 32768) {}

  acquire(): boolean {
    if (this.retained >= this.limit) return false;
    this.retained++;
    return true;
  }

  release(count: number): void {
    this.retained -= count;
  }

  get backlogged(): boolean { return this.pendingWrites > 0; }

  trackTimeout(staging: Promise<boolean>): void {
    this.pendingWrites++;
    const release = () => { this.pendingWrites--; };
    void staging.then(release, release);
  }
}

async function stage(directory: string, tmp: string, data: Buffer, signal: AbortSignal): Promise<boolean> {
  // Preserve headroom for the result, inventory and ordinary agent evidence.
  const space = await statfs(directory).catch(() => undefined);
  if (signal.aborted || (space && space.bsize > 0 && space.bavail * space.bsize < data.length + 4 * OBSERVATION_BYTES)) return false;
  try {
    await writeFile(tmp, data, { flag: "wx", mode: 0o600, signal });
    if (!signal.aborted) return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
  }
  // A late write can only touch this attempt's private, ignored staging file.
  await unlink(tmp).catch(() => {});
  return false;
}

/** No per-delta I/O. Each attempt has a bounded set of pending or completed requests. */
export class RequestRecorder {
  private readonly records = new Map<string, ModelRequest>();
  private dropped = 0;
  private closed = false;

  constructor(private readonly key: AttemptKey, private readonly publish?: ModelObserver,
    private readonly budget?: RequestBudget) {}

  stop(): void {
    this.closed = true;
  }

  close(): void {
    this.stop();
    this.budget?.release(this.records.size);
    this.records.clear();
  }

  readonly observe: ModelObserver = request => {
    if (this.closed) return;
    if (!isModelRequest(request)) { this.dropped++; return; }
    const old = this.records.get(request.id);
    if (old && (old.revision >= request.revision || old.status !== "running")) return;
    if (!old && (this.records.size >= MAX_REQUESTS || (this.budget && !this.budget.acquire()))) {
      if (request.status !== "running") this.dropped++;
      return;
    }
    const snapshot = { ...request, ...(request.gaps && { gaps: [...request.gaps] }) };
    this.records.set(request.id, snapshot);
    try { this.publish?.(structuredClone(snapshot)); }
    catch { /* Live delivery is optional. The sealed record remains authoritative. */ }
  };

  private encode(): Buffer {
    const lines: string[] = [];
    let bytes = 0, reduced = 0;
    const header = () => JSON.stringify({ schemaVersion: 1, key: this.key, dropped: this.dropped, reduced }) + "\n";
    const limit = OBSERVATION_BYTES - Buffer.byteLength(header()) - 64;
    for (const record of this.records.values()) {
      if (record.status === "running") { record.status = "interrupted"; record.revision++; }
      const line = JSON.stringify(record) + "\n";
      // All record fields are restricted to ASCII. Only the header may be multibyte.
      bytes += line.length;
      lines.push(line);
    }
    if (bytes > limit) {
      // Reclaim space across the attempt before omitting even one request.
      const reducedAt = new Set<number>();
      let index = 0;
      for (const record of this.records.values()) {
        if (bytes <= limit) break;
        if (record.gaps) {
          delete record.gaps;
          const compact = JSON.stringify(record) + "\n";
          bytes -= lines[index]!.length - compact.length;
          lines[index] = compact;
          reducedAt.add(index);
        }
        index++;
      }
      while (bytes > limit && lines.length) {
        bytes -= lines.pop()!.length;
        reducedAt.delete(lines.length);
        this.dropped++;
      }
      reduced = reducedAt.size;
    }
    const data = Buffer.from(header() + lines.join(""));
    if (data.length > OBSERVATION_BYTES) throw new Error("Observation header too large");
    return data;
  }

  /** Only expose the file after an exclusive, complete write. Never amend a committed inventory. */
  async seal(directory: string, files: FileManifest, inline = false): Promise<boolean> {
    this.stop();
    if (!this.records.size && !this.dropped) return true;
    const name = "runtime-observations.jsonl";
    const tmp = join(directory, ".evaluator-" + randomUUID() + ".tmp");
    let staged = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (files.inlineObservations || files.files.some(file => file.kind === OBSERVATION_KIND)) return false;
      const data = this.encode();
      if (inline && tryInline(files, data)) return true;
      if (this.budget?.backlogged) return false;
      const abort = new AbortController();
      const staging = stage(directory, tmp, data, abort.signal);
      const timeout = new Promise<false>(resolve => {
        timer = setTimeout(() => {
          abort.abort();
          this.budget?.trackTimeout(staging);
          resolve(false);
        }, STAGING_TIMEOUT_MS);
      });
      staged = await Promise.race([staging, timeout]);
      clearTimeout(timer);
      if (!staged) return false;
      const sha256 = createHash("sha256").update(data).digest("hex");
      await link(tmp, join(directory, name));
      files.files.push({ path: name, size: data.length, sha256, kind: OBSERVATION_KIND, format: "jsonl", required: false });
      files.files.sort((a, b) => a.path.localeCompare(b.path));
      return true;
    } catch { return false; }
    finally {
      clearTimeout(timer);
      this.close();
      if (staged) await unlink(tmp).catch(() => {});
    }
  }
}
