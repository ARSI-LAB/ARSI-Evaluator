import type { AttemptKey } from "../contracts/result.js";
import type { JsonValue } from "../contracts/task.js";
import { readAtif } from "./read-atif.js";

export type TrajectoryPrefix = {
  state: "complete" | "partial" | "missing";
  validRecords: number;
  lastEvent: JsonValue | null;
};

export async function readTrajectoryPrefix(root: string, key: AttemptKey): Promise<TrajectoryPrefix> {
  try {
    const doc = await readAtif(root, key);
    if (!doc) return { state: "missing", validRecords: 0, lastEvent: null };
    return { state: doc.extra.complete ? "complete" : "partial", validRecords: doc.steps.length, lastEvent: doc.steps.at(-1) ?? null };
  } catch {
    return { state: "partial", validRecords: 0, lastEvent: null };
  }
}
