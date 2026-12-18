import type { CleanupAction, CleanupContext, CleanupEvent, CleanupPhase, CleanupReason } from "../contracts/resources.js";
import { bounded } from "../execution/bounded.js";

export const defaultCleanupMs = 120_000;
const phases: CleanupPhase[] = ["stop", "confirm", "collect", "release"];

/** Created once per terminating scope. Normal stage handoffs use the business signal. */
export class CleanupBudget {
  private readonly end: number;
  readonly signal: AbortSignal;
  readonly collection: AbortSignal;

  constructor(ms: number, parent?: AbortSignal) {
    if (!Number.isFinite(ms) || ms <= 0 || ms > 2147483647) throw new RangeError("Invalid cleanup budget");
    this.end = performance.now() + ms;
    const timer = AbortSignal.timeout(Math.ceil(ms));
    this.signal = parent ? AbortSignal.any([timer, parent]) : timer;
    this.collection = AbortSignal.any([this.signal, AbortSignal.timeout(Math.ceil(ms - Math.min(ms / 4, 30000)))]);
  }

  remainingMs() { return this.signal.aborted ? 0 : Math.max(0, this.end - performance.now()); }

  context(reason: CleanupReason, phase: CleanupPhase): CleanupContext {
    return { reason, signal: phase === "collect" ? this.collection : this.signal, remainingMs: () => this.remainingMs() };
  }
}

export function validateCleanup(actions: readonly CleanupAction[]) {
  const ids = new Map<string, CleanupAction>();
  for (const action of actions) {
    if (!/^[a-zA-Z0-9_.:-]+$/u.test(action.id) || ids.has(action.id) || !phases.includes(action.phase) || typeof action.run !== "function")
      throw new TypeError("Invalid or duplicate cleanup action " + action.id);
    ids.set(action.id, action);
  }
  const seen = new Set<string>(), visiting = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    const action = ids.get(id);
    if (!action || visiting.has(id)) throw new TypeError("Unknown or cyclic cleanup dependency " + id);
    visiting.add(id);
    for (const key of [...action.after ?? [], ...action.requires ?? []]) visit(key);
    visiting.delete(id);
    seen.add(id);
  }
  for (const id of ids.keys()) visit(id);
  return ids;
}

/** Each branch advances independently. Only requires blocks a dependent after failure. */
export async function runCleanup(actions: readonly CleanupAction[],
  context: (phase: CleanupPhase) => CleanupContext,
  observe: (event: CleanupEvent, error?: unknown) => void) {
  const graph = validateCleanup(actions);
  const running = new Map<string, Promise<boolean>>();
  function start(id: string): Promise<boolean> {
    const previous = running.get(id);
    if (previous) return previous;
    const action = graph.get(id)!;
    const work = (async () => {
      const required = action.requires ?? [];
      const results = await Promise.all([...required, ...action.after ?? []].map(start));
      const blockedBy = required.find((_, i) => !results[i]);
      const phase = action.phase;
      if (blockedBy) {
        observe({ id, phase, status: "skipped", durationMs: 0, blockedBy });
        return false;
      }
      const active = context(phase);
      const began = performance.now();
      try {
        await bounded(() => action.run(active), active.signal);
        observe({ id, phase, status: "completed", durationMs: performance.now() - began });
        return true;
      } catch (error) {
        observe({ id, phase, status: active.signal.aborted ? "timed-out" : "failed", durationMs: performance.now() - began }, error);
        return false;
      }
    })();
    running.set(id, work);
    return work;
  }
  await Promise.all([...graph.keys()].map(start));
}
