/** Import offline result directories or uploaded files into the store. */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

import { TRAJECTORY_SEQ, broadcast, handleDoc } from "./ingest.js";
import { RT } from "./runtime.js";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const STATIC_NAMES = new Set(["agentx-summary.json", "trajectory.json"]);
const MAX_FILES = 5000;

type Entry = [string, string];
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
  for (const [rel, text] of entries) {
    if (basename(rel) === "trajectory.json") {
      try {
        const document = asObject(JSON.parse(text));
        const run = asObject(document.extra).run_id;
        const session = document.trajectory_id ?? document.session_id;
        if (typeof run === "string" && !ids.includes(run)) ids.push(run);
        if (typeof run === "string" && typeof session === "string") {
          documents.set(parts(rel).join("/"), { run, session });
        }
      } catch { /* Count invalid documents during import. */ }
    }
  }
  return { ids, documents };
}

/** Import (relative path, text) pairs, dispatching by file name. */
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

  for (const [rel, text] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))) {
    const name = basename(rel);
    if (name === "agentx-summary.json") {
      const directory = parts(rel).slice(0, -1);
      const identity = documents.get([...directory, "trajectory.json"].join("/"))
        ?? documents.get([...directory, "agent", "trajectory.json"].join("/"));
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
    } else if (name === "trajectory.json") {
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
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && STATIC_NAMES.has(entry.name)) {
        try {
          entries.push([relative(root, path).split(sep).join("/"), readFileSync(path, "utf8")]);
        } catch {
          // Skip unreadable artifacts.
        }
      }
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
    if (rel && typeof text === "string" && STATIC_NAMES.has(basename(rel))) entries.push([rel, text]);
  }
  return entries;
}
