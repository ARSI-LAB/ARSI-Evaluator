import type { HarnessObservations, ResourceEvent, ResourceFact } from "../contracts/observations.js";

export type FactState = "yes" | "no" | "unknown" | "not_applicable";
type EvidenceCoverage = "complete" | "partial" | "unsupported" | "unknown";
type Event = Extract<HarnessObservations["events"][number], { kind: "resource" }>;
type ResourceRow = Pick<ResourceEvent, "name" | "scope" | "type" | "instance" | "version"> & {
  facts: Record<ResourceFact, FactState>;
  coverage: Record<ResourceFact, EvidenceCoverage>;
  counts: Partial<Record<ResourceFact, number>>;
  errors: number;
  events: number[];
  lowerBound: boolean;
};

const facts: ResourceFact[] = ["configured", "enabled", "materialized", "available", "discovered", "read", "loaded", "invoked", "finished"];

function initial(event: Event, lowerBound: boolean): ResourceRow {
  const { type, scope, name, instance, version } = event;
  const text = type === "skill" || type === "instruction";
  return { type, scope, name, ...(instance && { instance }), ...(version && { version }),
    facts: { configured: "unknown", enabled: "unknown", materialized: "unknown", available: "unknown",
      discovered: "unknown", loaded: "unknown", read: text ? "unknown" : "not_applicable",
      invoked: text ? "not_applicable" : "unknown", finished: text ? "not_applicable" : "unknown" },
    coverage: { configured: "unknown", enabled: "unknown", materialized: "unknown", available: "unknown",
      discovered: "unknown", loaded: "unsupported", read: text ? "unknown" : "unsupported",
      invoked: text ? "unsupported" : "unknown", finished: text ? "unsupported" : "unknown" },
    counts: {}, errors: 0, events: [], lowerBound };
}

function identity(event: Event) {
  return JSON.stringify([event.type, event.scope, event.name, event.instance, event.scope === "unknown" ? event.benchmarkStep : null]);
}

/** Join a versionless observation only within one unambiguous identity and version.
 * Summary counts from an adapter never fill a per-resource flag. */
export function resourceEvidence(data: HarnessObservations) {
  const versions = new Map<string, Map<string, NonNullable<ResourceEvent["version"]>>>();
  for (const event of data.events) if (event.kind === "resource" && event.version) {
    const key = identity(event);
    const known = versions.get(key) ?? new Map();
    known.set(event.version.granularity + event.version.digest, event.version);
    versions.set(key, known);
  }
  const inventory = data.events.filter(event => event.kind === "inventory");
  const events = data.events.filter(event => event.kind === "resource");
  const groups = new Map<string, ResourceRow>();
  const lowerBound = data.dropped.events > 0;
  const conflicts = new Set<string>();
  for (const [index, event] of events.entries()) {
    const id = identity(event);
    const known = versions.get(id);
    const version = event.version ?? (known?.size === 1 ? [...known.values()][0] : undefined);
    const key = id + JSON.stringify([version?.digest, version?.granularity]);
    const row = groups.get(key) ?? initial({ ...event, ...(version && { version }) }, lowerBound);
    groups.set(key, row);
    row.events.push(index);
    const { fact, status } = event;
    const before = row.facts[fact];
    if (status === "error") {
      row.errors++;
      row.coverage[fact] = "partial";
      continue;
    }
    if (status === "yes") row.counts[fact] = (row.counts[fact] ?? 0) + 1;
    if (conflicts.has(key + fact) || before === "not_applicable" || before !== "unknown" && before !== status) {
      conflicts.add(key + fact);
      row.coverage[fact] = "partial";
      row.facts[fact] = "unknown";
      row.lowerBound = true;
    } else {
      row.facts[fact] = status;
      row.coverage[fact] = lowerBound || row.coverage[fact] === "partial" ? "partial" : "complete";
    }
  }
  const items = [...groups.values()];
  const coverage = facts.map(fact => {
    const eligible = items.filter(row => row.facts[fact] !== "not_applicable");
    const decidable = eligible.filter(row => row.facts[fact] !== "unknown");
    return { fact, observedResources: eligible.length, decidable: decidable.length,
      positive: decidable.filter(row => row.facts[fact] === "yes").length };
  });
  return { items, coverage, events, inventory, dropped: data.dropped,
    status: lowerBound ? "partial" : items.length ? "observed" : inventory.length ? "aggregate_only" : "unsupported" };
}
