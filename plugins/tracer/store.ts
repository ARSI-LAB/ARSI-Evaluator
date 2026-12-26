import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AttemptKey,
  AttemptPaths,
  AttemptRecord,
  AttemptSummary,
  FileManifest,
  ModelRequest,
  RemoteAttemptUpdate,
  ResultSnapshot,
  RunManifest,
  RunStore,
} from "arsi-evaluator";
import { checkedPath, harnessTraceRecord, isHarnessPreview, inlineObservationText, OBSERVATION_KIND, parseObservations, type JsonValue } from "arsi-evaluator";
import { LiveRequests } from "./live-requests.js";
import { datasetLabel } from "./observations.js";
import type { TracerClient } from "./client.js";
import { TrajectoryTailer } from "./tail.js";

const keyOf = (key: AttemptKey) => `${key.runId}/${key.unitId}/${key.attemptId}`;

/** Payload bytes the mirror may retain while the Collector is slow; beyond this, uploads are dropped with a warning. */
const MIRROR_BUDGET_BYTES = 64 * 1024 * 1024;
type EvidenceFile = FileManifest["files"][number];

async function verifiedText(root: string, file: EvidenceFile): Promise<string> {
  const data = await readFile(await checkedPath(root, file.path));
  if (data.length !== file.size || createHash("sha256").update(data).digest("hex") !== file.sha256)
    throw new Error("Committed evidence size or checksum mismatch");
  return data.toString("utf8");
}

/** Keeps the local store authoritative and mirrors the same evidence into the Collector. */
export class TracerStore implements RunStore {
  get supportsInlineObservations(): boolean { return this.inner.supportsInlineObservations === true; }

  private readonly allocations = new Map<string, AttemptPaths>();
  private readonly tails = new Map<string, TrajectoryTailer>();
  private readonly mirror: MirrorQueue;
  private readonly live: LiveRequests;
  private ready = Promise.resolve();
  private run?: { id: string; harness: boolean; liveTrajectory?: string; config: Record<string, JsonValue> };
  private runDirectory: string | null = null;

  constructor(
    private readonly inner: RunStore,
    private readonly client: TracerClient,
    private readonly warn: (message: string, level?: "info" | "warning") => void,
  ) {
    this.live = new LiveRequests(async batches => {
      await this.ready;
      await client.observations(batches, true);
    }, message => warn(message, "warning"));
    this.mirror = new MirrorQueue(MIRROR_BUDGET_BYTES, message => {
      this.client.markIncomplete();
      warn(message, "warning");
    });
    if ("controlDirectory" in inner) Object.defineProperty(this, "controlDirectory", { get: () => inner.controlDirectory });
    if (inner.currentUnitResult) this.currentUnitResult = inner.currentUnitResult.bind(inner);
    if (inner.remoteUnitResult) this.remoteUnitResult = inner.remoteUnitResult.bind(inner);
    if (inner.updateRemoteAttempt) this.updateRemoteAttempt = inner.updateRemoteAttempt.bind(inner);
    const importAttempt = inner.importAttempt?.bind(inner);
    if (importAttempt) this.importAttempt = async (record, files, sourceRoot) => {
      const accepted = await importAttempt(record, files, sourceRoot);
      if (!accepted) return false;
      const key = keyOf(record.key);
      const tailer = this.tails.get(key);
      this.tails.delete(key);
      const paths = this.allocations.get(key);
      this.allocations.delete(key);
      await this.mirrorAttempt(record, paths ?? { root: sourceRoot }, tailer, files, !paths);
      return true;
    };
  }

  declare readonly controlDirectory?: string;
  declare readonly remoteUnitResult?: NonNullable<RunStore["remoteUnitResult"]>;
  currentUnitResult?: (unitId: string) => Promise<AttemptRecord | null>;
  importAttempt?: (record: AttemptRecord, files: FileManifest, sourceRoot: string) => Promise<boolean>;
  updateRemoteAttempt?: (update: RemoteAttemptUpdate) => Promise<void>;

  async create(root: string, manifest: RunManifest, safeConfig: JsonValue): Promise<void> {
    await this.inner.create(root, manifest, safeConfig);
    await this.begin(join(root, manifest.runId), manifest);
  }

  async open(runDir: string): Promise<RunManifest> {
    const manifest = await this.inner.open(runDir);
    await this.begin(runDir, manifest);
    return manifest;
  }

  private async begin(directory: string, manifest: RunManifest) {
    const config = manifest.configSummary;
    const dataset = datasetLabel(manifest.source);
    this.run = { id: manifest.runId, harness: manifest.protocol.resultSchema === "harness.result",
      ...(manifest.protocol.liveTrajectory && { liveTrajectory: manifest.protocol.liveTrajectory }),
      config: { ...(config && typeof config === "object" && !Array.isArray(config) ? config : {}),
        ...(dataset && { dataset }),
        ...(manifest.units.length && { selectedUnits: manifest.units.length }) } };
    this.runDirectory = directory;
    this.ready = this.client.begin(manifest.runId, manifest.configFingerprint, this.run.config)
      .catch(() => this.warn("Tracer unavailable. The evaluation will continue locally.", "warning"));
  }

  async allocate(key: AttemptKey): Promise<AttemptPaths> {
    const paths = await this.inner.allocate(key);
    this.allocations.set(keyOf(key), paths);
    this.live.put(key);
    return paths;
  }

  observeModelRequest(key: AttemptKey, request: ModelRequest): void {
    this.inner.observeModelRequest?.(key, request);
    this.live.put(key, request);
  }

  observeEvidence(key: AttemptKey, kind: string, change: JsonValue): void {
    this.inner.observeEvidence?.(key, kind, change);
    if (kind === "harness-observations" && isHarnessPreview(change)) this.live.put(key, undefined, change);
  }

  observeWorkspace(key: AttemptKey, paths: AttemptPaths): void {
    this.inner.observeWorkspace?.(key, paths);
    if (this.run?.liveTrajectory) this.tail(key, paths, this.run.liveTrajectory);
  }

  listAttempts(): Promise<AttemptSummary[]> {
    return this.inner.listAttempts();
  }

  async updateRun(patch: Parameters<RunStore["updateRun"]>[0]): Promise<void> {
    await this.inner.updateRun(patch);
    const run = this.run;
    const dataset = datasetLabel(patch.source);
    if (run && ((patch.units && run.config.selectedUnits !== patch.units.length) || (dataset && run.config.dataset !== dataset))) {
      if (patch.units) run.config.selectedUnits = patch.units.length;
      if (dataset) run.config.dataset = dataset;
      this.ready = this.ready.then(() => this.client.begin(run.id, undefined, run.config))
        .catch(() => this.warn("Cannot update Tracer run information", "warning"));
    }
    if (this.run && patch.status !== undefined && patch.status !== "running") {
      const epoch = this.run.id;
      await this.client.drain(async () => {
        await this.stopTails();
        await this.flush();
        await this.client.finish(epoch);
        await this.exportArtifacts();
      });
    }
  }

  /**
   * Persists the deterministic outputs (signals + conclusion) next to the run
   * artifacts so downstream optimization reads a stable file instead of scraping
   * the UI. Best effort: a failure here must never change the run outcome.
   */
  private async exportArtifacts(): Promise<void> {
    const runId = this.run?.id;
    const base = this.runDirectory;
    if (!runId || !base) return;
    const epoch = encodeURIComponent(runId);
    const artifacts: Record<string, string> = { run_dir: base };
    const outputs: ReadonlyArray<readonly [string, string, string]> = [
      ["signals_json", `/v1/signals?epoch=${epoch}&format=json`, "signals.json"],
      ["signals_md", `/v1/signals?epoch=${epoch}&format=md`, "signals.md"],
      ["conclusion_json", `/v1/conclusion?epoch=${epoch}&format=json`, "conclusion.json"],
      ["conclusion_md", `/v1/conclusion?epoch=${epoch}&format=md`, "conclusion.md"],
    ];
    try {
      const directory = join(base, "analysis");
      await mkdir(directory, { recursive: true });
      for (const [key, query, name] of outputs) {
        const text = await this.client.get(query);
        if (!text) continue;
        const path = join(directory, name);
        await writeFile(path, text, "utf8");
        artifacts[key] = path;
      }
      if (artifacts.signals_json || artifacts.conclusion_json) {
        await this.client.artifacts(runId, artifacts);
      }
    } catch (error) {
      this.warn(`cannot write analysis outputs for run ${runId}: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  }

  async commit(record: AttemptRecord, files: FileManifest): Promise<void> {
    await this.inner.commit(record, files);
    const key = keyOf(record.key);
    const tailer = this.tails.get(key);
    this.tails.delete(key);
    const paths = this.allocations.get(key);
    this.allocations.delete(key);
    // The scheduler slot is released when this resolves, so uploads stay off the commit path.
    await this.mirrorAttempt(record, paths, tailer, files);
  }

  snapshot(): Promise<ResultSnapshot> {
    return this.inner.snapshot();
  }

  saveReportBundle(...args: Parameters<RunStore["saveReportBundle"]>): Promise<void> {
    return this.inner.saveReportBundle(...args);
  }

  async close(): Promise<void> {
    try { await this.dispose(); } finally { await this.inner.close(); }
  }

  async dispose(): Promise<void> {
    await this.client.drain(async () => {
      await this.stopTails();
      await this.flush();
    });
    this.allocations.clear();
  }

  /** Waits for queued uploads; shutdown paths and tests use this instead of sleeping. */
  async flush(): Promise<void> {
    await Promise.all([this.ready, this.mirror.flush(), this.live.flush()]);
  }

  private tail(key: AttemptKey, paths: AttemptPaths, path: string): void {
    const id = keyOf(key);
    void this.tails.get(id)?.stop();
    const tailer = new TrajectoryTailer(
      join(paths.root, path),
      async lines => {
        await this.ready;
        await this.client.ingest(key.attemptId, lines, key.runId);
      },
      this.warn,
    );
    this.tails.set(id, tailer);
    tailer.start();
  }

  private async stopTails(): Promise<void> {
    const tails = [...this.tails.values()];
    this.tails.clear();
    await Promise.all(tails.map(tailer => tailer.stop()));
  }

  /** Local allocations survive commit. A borrowed remote directory must be read before its owner releases it. */
  private async mirrorAttempt(record: AttemptRecord, paths: AttemptPaths | undefined, tailer: TrajectoryTailer | undefined,
    files: FileManifest, borrowed = false): Promise<void> {
    const stopped = tailer?.stop();
    let inline = files.inlineObservations;
    const size = (sources: EvidenceFile[]) => sources.reduce((sum, file) => sum + file.size, 1024 + (inline?.data.length ?? 0));
    const primary = files.files.some(file => file.kind === "trajectory" && file.format === "atif" && file.primary);
    let sources = files.files.filter(file => (file.kind === "trajectory" && file.format === "atif" && (!primary || file.primary)) ||
      file.kind === "agentx-summary" || file.kind === OBSERVATION_KIND || file.kind === "harness-observations");
    // Preserve outcomes and tiny request summaries when the full trajectory cannot fit.
    if (!this.mirror.fits(size(sources))) {
      this.client.markIncomplete();
      this.warn("Tracer queue is full. Import saved results to recover skipped evidence.", "warning");
      sources = sources.filter(file => file.kind === OBSERVATION_KIND || file.kind === "harness-observations");
      if (!this.mirror.fits(size(sources))) { sources = []; inline = undefined; }
    }
    const bytes = size(sources);
    const read = () => this.payloads(record, paths, sources, inline);
    const prepared = borrowed ? await read() : undefined;
    this.mirror.enqueue(keyOf(record.key), bytes, async () => {
      await Promise.all([this.ready, stopped]);
      if (this.client.stopped) return;
      const { lines, summaries, observations, ordinal, harness } = prepared ?? await read();
      const { attemptId, runId } = record.key;
      if (observations) await this.client.observations([{ ...observations, sealed: true }]);
      const payload = harnessTraceRecord(record, harness, this.run?.harness);
      await this.client.ingest(attemptId, [JSON.stringify(ordinal || "harnessObservations" in payload || "harnessAttempt" in payload
        ? { ...payload, ordinal: ordinal ?? 0 } : payload.resultRecord)], runId);
      if (lines.length) await this.client.ingest(attemptId, lines, runId);
      for (const summary of summaries) await this.client.ingest(summary.session, [summary.line], runId);
    });
  }

  private async payloads(record: AttemptRecord, paths: AttemptPaths | undefined, files: EvidenceFile[],
    inline: FileManifest["inlineObservations"]) {
    let ordinal: number | undefined;
    let observations;
    if (paths) {
      try {
        const allocation: unknown = JSON.parse(await readFile(await checkedPath(paths.root, "allocation.json"), "utf8"));
        if (allocation && typeof allocation === "object" && "ordinal" in allocation && typeof allocation.ordinal === "number" &&
            Number.isSafeInteger(allocation.ordinal) && allocation.ordinal > 0) ordinal = allocation.ordinal;
      } catch (error) {
        if (!isMissing(error)) this.warn("Cannot read the committed allocation ordinal", "warning");
      }
    }
    const evidence = files.find(file => file.kind === OBSERVATION_KIND && file.format === "jsonl");
    try {
      if (inline && evidence) throw new Error("Duplicate observation evidence");
      if (inline) observations = parseObservations(inlineObservationText(inline), record.key);
      else if (paths && evidence) observations = parseObservations(await verifiedText(paths.root, evidence), record.key);
    } catch {
      this.client.markIncomplete();
      this.warn("Cannot verify model observations for " + record.key.attemptId, "warning");
    }
    const diagnostics = files.filter(file => file.kind === "harness-observations");
    let harness: unknown;
    if (paths && diagnostics.length) {
      try {
        const entry = diagnostics[0];
        if (diagnostics.length !== 1 || entry?.format !== "json" || entry.required !== false || entry.stage !== undefined || entry.size > 256 * 1024)
          throw new TypeError("Invalid observation registration");
        harness = JSON.parse(await verifiedText(paths.root, entry));
      } catch {
        this.client.markIncomplete();
        harness = null;
        this.warn("Cannot verify Harness observations for " + record.key.attemptId, "warning");
      }
    }
    const lines = (await Promise.all(files.filter(file => file.kind === "trajectory")
      .map(file => this.readTrajectory(record, paths, file)))).flat();
    const summaries = (await Promise.all(files.filter(file => file.kind === "agentx-summary")
      .map(file => this.readSummary(record, paths, file)))).filter(summary => summary !== null);
    return { lines, summaries, ordinal, observations, harness };
  }

  /**
   * AgentX perf summaries are only written when an attempt is torn down, so report
   * one here to feed the inference/hardware metric pages. The raw summary has no
   * epoch and already carries kind="agentx", so wrap it with epoch/session/seq; a
   * fixed seq keeps re-reports from retries and resumes idempotent.
   */
  private async readSummary(record: AttemptRecord, paths: AttemptPaths | undefined, file: EvidenceFile): Promise<{ session: string; line: string } | null> {
    if (!paths) return null;
    try {
      const text = await verifiedText(paths.root, file);
      const session = file.stage ? record.key.attemptId + "/" + file.stage : record.key.attemptId;
      return { session, line: JSON.stringify({ session, epoch: record.key.runId, seq: 1, data: JSON.parse(text) as unknown }) };
    } catch (error) {
      this.client.markIncomplete();
      if (!isMissing(error)) {
        this.warn(`cannot read agentx summary for attempt ${record.key.attemptId}: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
      return null;
    }
  }

  /** Fallback for attempts without a tailer, e.g. a resumed run that never allocated. */
  private async readTrajectory(record: AttemptRecord, paths: AttemptPaths | undefined, file: EvidenceFile): Promise<string[]> {
    if (!paths) return [];
    try {
      const text = await verifiedText(paths.root, file);
      return [JSON.stringify(JSON.parse(text))];
    } catch (error) {
      this.client.markIncomplete();
      if (!isMissing(error)) this.clientWarn(record, error);
      return [];
    }
  }

  private clientWarn(record: AttemptRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.warn(`cannot read trajectory for attempt ${record.key.attemptId}: ${message}`, "warning");
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

type MirrorJob = () => Promise<void>;

/**
 * Serializes uploads per attempt and bounds how many payload bytes are retained, so a slow or
 * hung Collector can only delay the mirror, never the scheduler that produced the results.
 */
class MirrorQueue {
  private readonly chains = new Map<string, Promise<void>>();
  private bytes = 0;
  private pending = 0;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  private async run(job: MirrorJob): Promise<void> {
    if (this.active >= 4) await new Promise<void>(resolve => this.waiters.push(resolve));
    else this.active++;
    try { await job(); }
    finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }

  constructor(
    private readonly maxBytes: number,
    private readonly warn: (message: string) => void,
  ) {}

  fits(bytes: number): boolean {
    return this.pending < 1024 && this.bytes + bytes <= this.maxBytes;
  }

  enqueue(key: string, bytes: number, job: MirrorJob): boolean {
    if (!this.fits(bytes)) {
      this.warn(`tracer mirror queue is full; dropping the pending upload for ${key}`);
      return false;
    }
    this.pending++;
    this.bytes += bytes;
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.run(job)).catch(error => {
      this.warn(`tracer mirror upload failed for ${key}: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      this.pending--;
      this.bytes -= bytes;
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    this.chains.set(key, next);
    return true;
  }

  async flush(): Promise<void> {
    while (this.chains.size) await Promise.all([...this.chains.values()]);
  }
}
