import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Single-run fixtures must resolve to exactly one attempt per selected unit. */
export async function measurementPath(run: string, point: string): Promise<string> {
  const root = join(run, "measurements", point, "attempts");
  const entries = await readdir(root);
  if (entries.length !== 1 || !entries[0]) throw new Error("Expected one attempt for " + point);
  return join(root, entries[0]);
}
