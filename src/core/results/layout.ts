import type { ResultLayout, RunManifest } from "../contracts/result.js";
import type { EvaluationUnit } from "../contracts/task.js";
import type { EvaluationProtocol } from "../contracts/protocol.js";
import { assertJsonValue } from "../validation/input.js";

export function validateLayout(layout: ResultLayout, ids: readonly string[]): void {
  if (!layout || !layout.directories || !layout.metadata ||
    Object.keys(layout.directories).length !== ids.length || Object.keys(layout.metadata).length !== ids.length ||
    !Array.isArray(layout.requestedMetrics) || layout.requestedMetrics.some(name => !/^[a-z]+\/[a-z]+$/u.test(name)))
    throw new TypeError("Invalid evidence layout");
  const seen = new Set<string>();
  for (const id of ids) {
    const name = layout.directories[id];
    if (!Object.hasOwn(layout.directories, id) || !Object.hasOwn(layout.metadata, id) ||
        typeof name !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,126}[a-z0-9_-]$|^[a-z0-9]$/iu.test(name) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/iu.test(name) || seen.has(name.toLowerCase()))
      throw new TypeError("Unsafe or duplicate evidence directory");
    seen.add(name.toLowerCase());
    assertJsonValue(layout.metadata[id], "unit metadata");
  }
}

/** Resolve names exactly once at source selection, before the first allocation. */
export function planLayout(protocol: EvaluationProtocol, selected: readonly EvaluationUnit[]): RunManifest["resultLayout"] {
  const directory = protocol.evidenceName;
  if (!directory) return undefined;
  const layout: ResultLayout = {
    directories: Object.fromEntries(selected.map(ref => [ref.id, directory(structuredClone(ref))])),
    metadata: Object.fromEntries(selected.map(ref => [ref.id, ref.dimensions ?? null])),
    requestedMetrics: [...(protocol.metricFiles ?? [])],
  };
  validateLayout(layout, selected.map(ref => ref.id));
  return layout;
}
