import type { AttemptKey } from "../../../core/contracts/result.js";
import type { HarnessObservations, HarnessPreview } from "../contracts/observations.js";
import { taskEvidence } from "./projection.js";
import { resourceEvidence } from "./resources.js";

/** Project ordered, deduplicated previews through the same rules as the sealed attempt.
 * No provisional success, reward or verifier output can enter this representation. */
export function projectLiveHarness(key: AttemptKey, changes: readonly HarnessPreview[]) {
  const data: HarnessObservations = { schemaVersion: 1, key, inputs: [], events: [],
    dropped: { inputs: 0, events: 0, steps: [] } };
  const stages: Extract<HarnessPreview, { kind: "stage" }>[] = [];
  const inputs = new Map<string | null, HarnessObservations["inputs"][number]>();
  let last = 0, missed = 0;
  for (const change of changes) {
    if (change.sequence <= last) continue;
    missed += change.sequence - last - 1;
    last = change.sequence;
    switch (change.kind) {
      case "input": inputs.set(change.input.benchmarkStep, change.input); break;
      case "event": data.events.push(change.event); break;
      case "stage": stages.push(change); break;
      case "coverage": data.dropped.inputs = change.inputs; data.dropped.events = change.events; break;
    }
  }
  data.inputs = [...inputs.values()];
  const resources = resourceEvidence(data);
  if (missed) {
    for (const item of resources.items) item.lowerBound = true;
    resources.status = "partial";
  }
  return { live: true, stage: stages.at(-1)?.stage, stages, revision: last, missed,
    task: taskEvidence(undefined, data), resources, context: data.events.filter(event => event.kind === "context") };
}
