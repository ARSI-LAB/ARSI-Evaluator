/** Import offline result directories or uploaded files into the store. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

import { TRAJECTORY_SEQ, broadcast, handleDoc, guessKind } from "./ingest.js";
import { RT } from "./runtime.js";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_FILES = 5000;

type Entry = [string, string, string?, string?];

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
export async function importStatic(entries: Entry[], fixedEpoch: string, fallbackEpoch: string): Promise<ImportResult> {
  const counts = { summary: 0, trajectory: 0, skipped: 0, errors: 0 };
  const epochs: string[] = [];
  // Uploaded files carry no epoch; a single shared runId becomes the default.
  const { ids: runIds, documents } = entryIdentities(entries);
  const defaultEpoch = fixedEpoch || (runIds.length === 1 ? runIds[0]! : fallbackEpoch);

  const epochOf = (rel: string): string => {
    const epoch = fixedEpoch || staticEpoch(rel, defaultEpoch);
    if (!epochs.includes(epoch)) epochs.push(epoch);
    return epoch;
  };

  for (const [rel, text, kind, group] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))) {
    const name = kindOf(text, kind);
    if (name === "summary") {
      const identity = documents.get(group ?? dirname(rel));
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
  if (RT.store !== null) {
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

/** Read every recognized artifact under a directory. */
export function collectDirEntries(root: string): Entry[] {
  const entries: Entry[] = [];
  const walk = (dir: string): void => {
    const children = readdirSync(dir, { withFileTypes: true });
    if (!children.some(entry => entry.isFile() && entry.name === "files.json") ||
        !children.some(entry => entry.isFile() && entry.name === "allocation.json")) {
      for (const child of children) if (child.isDirectory()) walk(join(dir, child.name));
      return;
    }
    const inventory = asObject(JSON.parse(readFileSync(join(dir, "files.json"), "utf8")));
    if (inventory.schemaVersion !== 3 || !Array.isArray(inventory.files)) throw new Error("Unsupported evidence inventory");
    const files = inventory.files.map(asObject);
    const merged = files.some(file => file.kind === "trajectory" && file.format === "atif" && file.primary);
    for (const file of files) {
      const kind = file.kind === "agentx-summary" ? "summary" :
        file.kind === "trajectory" && file.format === "atif" && (!merged || file.primary) ? "trajectory" : null;
      if (!kind || typeof file.path !== "string") continue;
      let path = dir;
      for (const part of file.path.split("/")) {
        if (!part || [".", ".."].includes(part) || /[\\:]/u.test(part)) throw new Error("Unsafe evidence path");
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) throw new Error("Symlink in evidence path");
      }
      if (!lstatSync(path).isFile()) throw new Error("Invalid evidence file");
      const bytes = readFileSync(path);
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("Evidence checksum mismatch");
      entries.push([relative(root, path).split(sep).join("/"), bytes.toString("utf8"), kind,
        JSON.stringify([dir, file.stage ?? null])]);
    }
  };
  walk(root);
  return entries;
}

/** Normalize the JSON upload payload into (relative path, text) entries. */
export function parseFilesPayload(files: unknown): Entry[] {
  if (!Array.isArray(files)) return [];
  const entries: Entry[] = [];
  for (const item of files.slice(0, MAX_FILES)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Obj;
    const rel = String(record.path ?? "").trim();
    const text = record.text;
    if (rel && typeof text === "string" && ["summary", "trajectory"].includes(kindOf(text))) entries.push([rel, text]);
  }
  return entries;
}
