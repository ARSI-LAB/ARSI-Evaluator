import { createHash } from "node:crypto";
import type { RunManifest, UnitEntry } from "../contracts/result.js";
import type { EvaluationUnit } from "../contracts/task.js";
import type { EvaluationProtocol } from "../contracts/protocol.js";
import { assertJsonValue } from "../validation/input.js";

const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/iu;
const safe = /^[a-z0-9][a-z0-9_.-]{0,126}[a-z0-9_-]$|^[a-z0-9]$/iu;
const cache = new WeakMap<UnitEntry[], Map<string, UnitEntry>>();

export function findUnit(run: Pick<RunManifest, "units">, id: string) {
  let index = cache.get(run.units);
  if (!index) {
    index = new Map(run.units.map(item => [item.id, item]));
    cache.set(run.units, index);
  }
  return index.get(id);
}

export function validateLayout(units: UnitEntry[]): void {
  if (!Array.isArray(units)) throw new TypeError("Missing unit inventory");
  const seen = new Set<string>(), ids = new Set<string>();
  for (const { id, directory, dimensions } of units) {
    if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof directory !== "string" ||
        !safe.test(directory) || reserved.test(directory) || seen.has(directory.toLowerCase()))
      throw new TypeError("Unsafe or duplicate evaluation unit");
    seen.add(directory.toLowerCase());
    ids.add(id);
    assertJsonValue(dimensions, "unit dimensions");
  }
}

export function planLayout(protocol: Pick<EvaluationProtocol, "evidenceName">, selected: readonly EvaluationUnit[]): UnitEntry[] {
  const counts = new Map<string, number>();
  const names = selected.map(unit => {
    const raw = protocol.evidenceName?.(structuredClone(unit)) ?? "";
    const digest = createHash("sha256").update(unit.id).digest("hex");
    const slug = raw.replace(/[^a-zA-Z0-9_-]+/gu, "-").replace(/^[-_]+|-+$/gu, "").slice(0, 62);
    const name = !raw || !slug || /^(?:[a-z]:|[\\/])/iu.test(raw) ? digest
      : safe.test(raw) && !reserved.test(raw) ? raw : slug + "-" + digest.slice(0, 12);
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { name, key, digest };
  });
  const used = new Set(counts.keys());
  // Resolve only collisions in digest order. Even two equal short suffixes must
  // receive the same directories when selection order changes.
  const collisions = names.filter(item => (counts.get(item.key) ?? 0) > 1);
  collisions.sort((a, b) => a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0);
  for (const item of collisions) {
    for (let n = 12; ; n += 4) {
      if (n > item.digest.length) throw new TypeError("Duplicate evaluation unit");
      const candidate = item.name.slice(0, 62) + "-" + item.digest.slice(0, n);
      if (used.has(candidate.toLowerCase())) continue;
      item.name = candidate;
      used.add(candidate.toLowerCase());
      break;
    }
  }
  const units = selected.map(({ id, dimensions }, i) => ({
    id, directory: names[i]!.name, dimensions: structuredClone(dimensions ?? null),
  }));
  validateLayout(units);
  return units;
}
