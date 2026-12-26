import { createHash } from "node:crypto";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { ResourceKind, ResourceScope, RuntimeObservation } from "../../domains/harness/contracts/observations.js";
import type { ResourceIdentity } from "./resource-tree.mjs";

export function observeRuntime(context: Pick<AttemptContext, "observeRuntime">, event: RuntimeObservation): void {
  try { context.observeRuntime?.(event); } catch { /* Diagnostics cannot affect the runtime. */ }
}

/** A nested resource needs an origin even when two packages publish the same Skill name. */
export function skillSlot(file: string, name: string): string | undefined {
  return file === "skills/" + name + "/SKILL.md" ? undefined :
    "slot-" + createHash("sha256").update(file).digest("hex").slice(0, 20);
}

/** The digest describes the installed tree as a whole, never an individual Skill. */
export function observeTree(context: AttemptContext, candidate: ResourceIdentity, scope: ResourceScope,
  fact: "configured" | "materialized", status: "yes" | "error" = "yes", inventory: string[] = []): void {
  if (!context.observeRuntime) return;
  const other = inventory.filter(path => !path.startsWith("skills/"));
  const files = candidate.skillFiles ? [...other, ...candidate.skillFiles.slice(0, 256)] : inventory;
  for (const file of files.slice(0, 256)) {
    const parts = file.split("/");
    const group = parts[0];
    const type = parts.at(-1) === "package.json" ? (group === "extensions" ? "extension" : "plugin")
      : file === "AGENTS.md" || file === "agent/instructions.md" ? "instruction" : "skill";
    const source = type === "skill" && (group === "extensions" || group === "plugins") ? "plugin" : scope;
    const name = type === "instruction" ? parts.at(-1)
      : type === "skill" && parts.at(-1)?.toLowerCase() !== "skill.md" ? parts.at(-1)?.replace(/\.md$/iu, "") : parts.at(-2);
    if (!name) continue;
    const instance = type === "skill" ? skillSlot(file, name) : undefined;
    observeRuntime(context, { kind: "resource", source: fact === "configured" ? "configuration" : "runtime",
      scope: source, name, type, fact, status, ...(status === "error" && { error: "installation" }),
      version: { digest: candidate.digest.replace(/^sha256:/u, ""), granularity: "collection" },
      ...(instance && { instance }) });
  }
  const total = candidate.skillFiles ? other.length + candidate.skillFiles.length : inventory.length;
  if (total > 256) observeRuntime(context, { kind: "dropped", source: "runtime", count: total - 256 });
}

export function observeConfigured(context: AttemptContext, type: ResourceKind, name: string, digest: string): void {
  observeRuntime(context, { kind: "resource", source: "configuration", scope: "user", name, type,
    fact: "configured", status: "yes", version: { digest, granularity: "collection" } });
}
