/** Import offline result directories or uploaded files into the store. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { assertAtif, assertAttemptRecord, evidencePath, inlineObservationText, OBSERVATION_BYTES, OBSERVATION_KIND, parseObservations } from "arsi-evaluator";
import { attemptKey, datasetLabel } from "../observations.js";
import { outcomeFromResult } from "./outcome.js";

import { TRAJECTORY_SEQ, broadcast, handleDoc, guessKind } from "./ingest.js";
import { RT } from "./runtime.js";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_FILES = 5000;

type Entry = [string, string, string?, string?, ({ run: string; session: string } | undefined)?, unknown?, boolean?];

function kindOf(text: string, declared?: string): string {
  if (declared) return declared;
  try { return guessKind(JSON.parse(text)); }
  catch { return "unknown"; }
}
type Obj = Record<string, unknown>;

export interface ImportResult {
  epoch: string;
  epochs: string[];
  summary: number;
  trajectory: number;
  results: number;
  requests: number;
  skipped: number;
  errors: number;
}

function parts(rel: string): string[] {
  return rel.split(/[\\/]/).filter(part => part.length > 0);
}

function asObject(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {};
}

/** Use attempts/<attemptId> as session id when the path exposes one. */
function staticAttempt(rel: string): string {
  const segments = parts(rel);
  const index = segments.lastIndexOf("attempts");
  if (index >= 0 && index + 1 < segments.length) return segments[index + 1]!;
  const parent = dirname(rel);
  return parent === "." ? "static" : basename(parent) || "static";
}

/** Prefer the picked run directory, then the first uuid in the relative path. */
function staticEpoch(rel: string, fallback: string): string {
  if (UUID_RE.test(fallback || "")) return fallback;
  for (const part of parts(rel)) {
    if (UUID_RE.test(part)) return part;
  }
  return fallback || "static";
}

/** Without a directory, derive a stable session from the workload. */
function summarySession(rel: string, data: unknown): string {
  if (parts(rel).length > 1) return staticAttempt(rel);
  const workload = asObject(asObject(data).workload);
  const bits = [String(workload.mode ?? ""), String(workload.variant ?? "")];
  if (workload.concurrency !== null && workload.concurrency !== undefined) bits.push(`c${String(workload.concurrency)}`);
  return bits.filter(bit => bit).join("-") || basename(rel).replace(/\.[^.]+$/, "");
}

/** Associate offline summaries with the run and phase recorded in their trajectory. */
function entryIdentities(entries: Entry[]) {
  const ids: string[] = [];
  const documents = new Map<string, { run: string; session: string }>();
  for (const [rel, text, kind, group] of entries) {
    if (kindOf(text, kind) === "trajectory") {
      try {
        const document = asObject(JSON.parse(text));
        const run = asObject(document.extra).run_id;
        const session = document.trajectory_id ?? document.session_id;
        if (typeof run === "string" && !ids.includes(run)) ids.push(run);
        if (typeof run === "string" && typeof session === "string") {
          documents.set(group ?? dirname(rel), { run, session });
        }
      } catch { /* Count invalid documents during import. */ }
    }
  }
  return { ids, documents };
}

/** Import (relative path, text) pairs, using registered purposes or standalone document content. */
export async function importStatic(entries: Entry[], fixedEpoch: string, fallbackEpoch: string, finish = true): Promise<ImportResult> {
  const counts = { summary: 0, trajectory: 0, results: 0, requests: 0, skipped: 0, errors: 0 };
  const epochs: string[] = [];
  // Uploaded files carry no epoch; a single shared runId becomes the default.
  const { ids: runIds, documents } = entryIdentities(entries);
  const defaultEpoch = fixedEpoch || (runIds.length === 1 ? runIds[0]! : fallbackEpoch);

  const epochOf = (rel: string): string => {
    const epoch = fixedEpoch || staticEpoch(rel, defaultEpoch);
    if (!epochs.includes(epoch)) epochs.push(epoch);
    return epoch;
  };

  for (const [rel, text, kind, group, registered, harness, harnessAttempt] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))) {
    const name = kindOf(text, kind);
    if (name === "result" && RT.store) {
      const result = outcomeFromResult(JSON.parse(text), harness, harnessAttempt);
      if (!result) throw Error("Invalid committed attempt");
      const epoch = fixedEpoch || String(result.run_id);
      if (!epochs.includes(epoch)) epochs.push(epoch);
      RT.db.addOutcome(epoch, result, Number(group));
      counts.results++;
      broadcast({ epoch, kind: "outcome" });
    } else if (name === OBSERVATION_KIND && RT.store) {
      const batch = parseObservations(text);
      const epoch = fixedEpoch || batch.key.runId;
      if (!epochs.includes(epoch)) epochs.push(epoch);
      RT.db.observe([{ ...batch, sealed: true, key: { ...batch.key, runId: epoch } }]);
      counts.requests += batch.requests.length;
      broadcast({ epoch, kind: "observations" });
    } else if (name === "run" && RT.store) {
      const manifest = asObject(JSON.parse(text));
      const epoch = fixedEpoch || String(manifest.runId);
      RT.db.upsertRun(epoch, null, null, manifest.configFingerprint, asObject(manifest.configSummary));
    } else if (name === "summary") {
      const identity = documents.get(group ?? dirname(rel)) ?? registered;
      const epoch = fixedEpoch || identity?.run || epochOf(rel);
      if (!epochs.includes(epoch)) epochs.push(epoch);
      let data: unknown;
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        counts.errors += 1;
        continue;
      }
      const event = await handleDoc(null, { session: identity?.session ?? summarySession(rel, data), epoch, seq: 1, data });
      if (event === null) {
        counts.skipped += 1;
      } else {
        counts.summary += 1;
        broadcast(event);
      }
    } else if (name === "trajectory") {
      let data: unknown;
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        counts.errors += 1;
        continue;
      }
      const record = asObject(data);
      if (record.schema_version !== "ATIF-v1.7" || !Array.isArray(record.steps)) {
        counts.skipped += 1;
        continue;
      }
      const meta = asObject(record.extra);
      const epoch = fixedEpoch || (typeof meta.run_id === "string" ? meta.run_id : epochOf(rel));
      if (!epochs.includes(epoch)) epochs.push(epoch);
      const session = String(record.trajectory_id ?? record.session_id ?? staticAttempt(rel));
      const event = await handleDoc(null, { session, epoch, seq: TRAJECTORY_SEQ, data });
      if (event === null) {
        counts.skipped += 1;
      } else {
        counts.trajectory += 1;
        broadcast(event);
      }
    }
  }

  // Imported snapshots never emit a finish event; mark them finished so
  // background analysis is not blocked forever.
  if (finish && RT.store !== null) {
    const db = RT.store;
    for (const epoch of epochs) {
      const run = db.getRun(epoch) ?? {};
      if (String(run.status ?? "").toLowerCase() !== "finished") db.finishRun(epoch);
    }
  }

  return {
    epoch: epochs.length > 0 ? epochs[0]! : fixedEpoch || fallbackEpoch,
    epochs,
    ...counts,
  };
}

type RunOwner = { root: string; id: string; harness: boolean; directories: Map<string, string>; metadata: Entry };

function runOwner(root: string, text: string): RunOwner | undefined {
  const manifest = asObject(JSON.parse(text));
  const protocol = asObject(manifest.protocol);
  if (manifest.schemaVersion !== 4 || typeof manifest.runId !== "string" ||
      typeof protocol.root !== "string" || !Array.isArray(manifest.units)) return;
  const directories = new Map<string, string>();
  for (const value of manifest.units) {
    const unit = asObject(value);
    if (typeof unit.id !== "string" || typeof unit.directory !== "string" || directories.has(unit.id))
      throw Error("Invalid run unit");
    directories.set(unit.id, root + evidencePath(protocol.root + "/" + unit.directory) + "/attempts/");
  }
  const dataset = datasetLabel(manifest.source);
  const metadata = { runId: manifest.runId, configFingerprint: manifest.configFingerprint,
    configSummary: { ...asObject(manifest.configSummary), selectedUnits: directories.size, ...(dataset && { dataset }) } };
  return { root, id: manifest.runId, harness: protocol.resultSchema === "harness.result", directories, metadata: [root + "manifest.json", JSON.stringify(metadata), "run"] };
}

// A folder upload and a local directory must pass the same checks. Ignore
// unregistered files, including secondary trajectories and solver workspaces.
function registeredEntries(dir: string, read: (name: string) => Buffer, committed: boolean, owner?: RunOwner): Entry[] {
  const entries: Entry[] = [];
  const allocation = asObject(JSON.parse(read("allocation.json").toString("utf8")));
  const inventory = asObject(JSON.parse(read("files.json").toString("utf8")));
  if (inventory.schemaVersion !== 3 || !Array.isArray(inventory.files)) throw Error("Unsupported evidence inventory");
  if (!committed && (owner || allocation.key)) return [];
  const key = committed ? attemptKey(allocation.key) : undefined;
  const files = inventory.files.map(asObject);
  if (key) {
    const ordinal = allocation.ordinal;
    if (!Number.isSafeInteger(ordinal) || typeof ordinal !== "number" || ordinal < 1) throw Error("Invalid allocation ordinal");
    if (owner && (key.runId !== owner.id || dir !== owner.directories.get(key.unitId) + key.attemptId + "/"))
      throw Error("Attempt does not match run manifest");
    if (dir.endsWith("/attempts/" + key.attemptId + "/") === false && dir.includes("/attempts/"))
      throw Error("Attempt directory mismatch");
    const text = read("result.json").toString("utf8");
    const result: unknown = JSON.parse(text);
    assertAttemptRecord(result);
    if (result.key.runId !== key.runId || result.key.unitId !== key.unitId || result.key.attemptId !== key.attemptId)
      throw Error("Result does not match allocation");
    let harness: unknown;
    const registered = files.filter(file => file.kind === "harness-observations");
    if (registered.length) {
      try {
        const file = registered[0];
        if (registered.length !== 1 || file?.format !== "json" || file.required !== false || file.stage !== undefined
          || typeof file.path !== "string" || file.path !== evidencePath(file.path) || Number(file.size) > 256 * 1024
          || files.some(other => other !== file && other.path === file.path)) throw Error("Invalid optional evidence");
        const bytes = read(file.path);
        if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256)
          throw Error("Invalid optional checksum");
        harness = JSON.parse(bytes.toString("utf8"));
      } catch { harness = null; }
    }
    entries.push([dir + "result.json", text, "result", String(ordinal), undefined, harness, owner?.harness === true]);
  }

  const merged = files.some(file => file.kind === "trajectory" && file.format === "atif" && file.primary);
  const seen = new Set<string>();
  let observations = false;
  if (key && inventory.inlineObservations !== undefined) {
    if (files.some(file => file.kind === OBSERVATION_KIND)) throw Error("Duplicate observation evidence");
    const text = inlineObservationText(inventory.inlineObservations);
    parseObservations(text, key);
    entries.push([dir + "files.json", text, OBSERVATION_KIND, JSON.stringify([dir, null])]);
    observations = true;
  }
  for (const file of files) {
    const kind = file.kind === "agentx-summary" ? "summary" :
      file.kind === "trajectory" && file.format === "atif" && (!merged || file.primary) ? "trajectory" :
      file.kind === OBSERVATION_KIND && file.format === "jsonl" && key ? OBSERVATION_KIND : null;
    if (!kind) continue;
    if (typeof file.path !== "string" || seen.has(file.path) || /[\\:]/u.test(file.path)) throw Error("Unsafe evidence path");
    const path = evidencePath(file.path);
    seen.add(path);
    if (kind === OBSERVATION_KIND && (observations || Number(file.size) > OBSERVATION_BYTES))
      throw Error("Duplicate or oversized observation evidence");
    const bytes = read(path);
    if (file.size !== bytes.length || createHash("sha256").update(bytes).digest("hex") !== file.sha256)
      throw Error("Evidence size or checksum mismatch");
    const text = bytes.toString("utf8");
    if (kind === OBSERVATION_KIND) {
      observations = true;
      parseObservations(text, key);
    }
    if (key && kind === "trajectory") assertAtif(JSON.parse(text), key);
    const entry: Entry = [dir + path, text, kind, JSON.stringify([dir, file.stage ?? null])];
    if (key && kind === "summary") entry.push({ run: key.runId,
      session: file.stage ? key.attemptId + "/" + String(file.stage) : key.attemptId });
    entries.push(entry);
  }
  return entries;
}

function* directoryGroups(root: string, dir = root, parent?: RunOwner): Generator<Entry[]> {
  if (lstatSync(dir).isSymbolicLink()) throw Error("Symlink in evidence path");
  const children = readdirSync(dir, { withFileTypes: true });
  const names = new Set(children.filter(child => child.isFile()).map(child => child.name));
  const prefix = dir === root ? "" : relative(root, dir).split(sep).join("/") + "/";
  const read = (path: string) => {
    let location = dir;
    for (const part of path.split("/")) {
      location = join(location, part);
      if (lstatSync(location).isSymbolicLink()) throw Error("Symlink in evidence path");
    }
    const stat = lstatSync(location);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) throw Error("Invalid or oversized evidence file");
    return readFileSync(location);
  };
  if (names.has("files.json") && names.has("allocation.json")) {
    yield registeredEntries(prefix, read, names.has("result.json"), parent);
    return;
  }
  const owner = !parent && names.has("manifest.json") ? runOwner(prefix, read("manifest.json").toString("utf8")) : parent;
  if (owner && !parent) yield [owner.metadata];
  for (const child of children) if (child.isDirectory()) yield* directoryGroups(root, join(dir, child.name), owner);
}

export function collectDirEntries(root: string): Entry[] {
  return [...directoryGroups(root)].flat();
}

/** Release each attempt's text before reading the next one. Let HTTP/SSE run in between. */
export async function importDirectory(root: string, fixedEpoch = ""): Promise<ImportResult> {
  const total: ImportResult = { epoch: fixedEpoch || basename(root), epochs: [], results: 0, requests: 0,
    trajectory: 0, summary: 0, skipped: 0, errors: 0 };
  const seen = new Set<string>();
  for (const group of directoryGroups(root)) {
    const batch = await importStatic(group, fixedEpoch, basename(root), false);
    for (const epoch of batch.epochs) seen.add(epoch);
    for (const key of ["summary", "trajectory", "results", "requests", "skipped", "errors"] as const) total[key] += batch[key];
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  total.epochs = [...seen];
  total.epoch = total.epochs[0] ?? total.epoch;
  for (const epoch of seen) {
    RT.store?.finishRun(epoch);
    broadcast({ epoch, kind: "finish" });
  }
  return total;
}

export function parseFilesPayload(files: unknown): Entry[] {
  if (!Array.isArray(files)) return [];
  if (files.length > MAX_FILES) throw Error("Too many files in upload");
  const byPath = new Map<string, string>();
  for (const item of files) {
    const { path, text } = asObject(item);
    if (typeof path !== "string" || !path || typeof text !== "string") continue;
    if (byPath.has(path) || /[\\:]/u.test(path)) throw Error("Unsafe or duplicate upload path");
    byPath.set(evidencePath(path), text);
  }
  const owners: RunOwner[] = [];
  for (const [path, text] of byPath) if (basename(path) === "manifest.json") {
    const owner = runOwner(path.slice(0, -"manifest.json".length), text);
    if (owner) owners.push(owner);
  }
  const entries: Entry[] = [];
  const inventories = [...byPath.keys()].filter(path => basename(path) === "files.json");
  if (!inventories.length) {
    for (const [path, text] of byPath) if (["summary", "trajectory"].includes(kindOf(text))) entries.push([path, text]);
    return entries;
  }
  entries.push(...owners.map(owner => owner.metadata));
  for (const path of inventories) {
    const dir = path.slice(0, -"files.json".length);
    const read = (name: string) => {
      const value = byPath.get(dir + name);
      if (value === undefined) throw Error("Missing registered file in upload");
      return Buffer.from(value);
    };
    const owner = owners.filter(item => dir.startsWith(item.root)).sort((a, b) => b.root.length - a.root.length)[0];
    entries.push(...registeredEntries(dir, read, byPath.has(dir + "result.json"), owner));
  }
  return entries;
}
