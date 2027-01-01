import { trackResource } from "./recovery.js";
import { DEFAULT_CLEANUP_TIMEOUT_MS } from "../policies/timeouts.js";
import type { CleanupContext, CleanupEvent, CleanupPhase, CleanupAction, ResourceDefinition, ResourceLease,
  ResourceScopeManager, ResourceHandle } from "../contracts/resources.js";
import { CleanupBudget, runCleanup, validateCleanup } from "./cleanup.js";

type Context = (phase: CleanupPhase) => CleanupContext;
type Observe = (event: CleanupEvent, error?: unknown) => void;
type Shared = <T>(spec: ResourceHandle<T>) => Promise<T>;

// Track use by lease identity, including a stage borrowing its attempt's target.
// A target stays active for existing operations while refusing new ones during return.
type TargetState = {
  scope: "stage" | "attempt";
  returning: boolean;
  children: Set<ResourceLease<unknown>>;
  opening: Set<Promise<unknown>>;
};
const targets = new WeakMap<ResourceLease<unknown>, TargetState>();

function actionsFor<T>(spec: ResourceDefinition<T>, value: T): CleanupAction[] {
  if (spec.ownership === "borrowed")
    return [{ id: spec.key + ".return", phase: "release", run: async active => spec.returnLease?.(value, active) }];
  const actions: CleanupAction[] = [];
  for (const phase of ["stop", "confirm", "collect", "release"] as const) {
    const run = spec.cleanup[phase];
    if (!run) continue;
    const prior = actions.at(-1)?.id;
    actions.push({ id: spec.key + "." + phase, phase,
      ...(prior ? phase === "collect" ? { requires: [prior] } : { after: [prior] } : {}),
      async run(active) {
        if (spec.ownership === "operation" && (phase === "stop" || phase === "release") &&
          (!spec.target.active || !await spec.control(active.signal))) throw new Error("External operation control unconfirmed");
        await run(value, active);
      } });
  }
  return actions;
}

export class ResourceScope implements ResourceScopeManager {
  private closing?: Promise<void>;
  private readonly keys = new Set<string>();
  private readonly leases = new Set<ResourceLease<unknown>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly planActions: CleanupAction[] = [];

  constructor(readonly kind: "stage" | "attempt", private readonly signal: AbortSignal,
    private readonly context: Context, private readonly observe: Observe, private readonly shared?: Shared,
    private readonly returnLease?: (spec: { key: string; scope: "run" | "worker" }, reusable: boolean) => void) {}

  plan(actions: readonly CleanupAction[]): void {
    this.assertOpen();
    validateCleanup([...this.planActions, ...actions]);
    this.planActions.push(...actions.map(a => ({ ...a, after: [...a.after ?? []], requires: [...a.requires ?? []] })));
  }

  private assertOpen() {
    this.signal.throwIfAborted();
    if (this.closing) throw new Error("Resource scope is closing");
  }

  async acquire<T>(spec: ResourceDefinition<T>): Promise<ResourceLease<T>> {
    this.assertOpen();
    const scope = spec.scope ?? this.kind;
    const key = scope + ":" + spec.key;
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(spec.key) || this.keys.has(key)) throw new TypeError("Invalid or duplicate resource " + key);
    if (scope !== this.kind && scope !== "run" && scope !== "worker") throw new TypeError("Acquire from the owning scope");
    if (!["owned", "borrowed", "operation"].includes(spec.ownership) || "dispose" in spec ||
        (spec.ownership === "borrowed" && ("cleanup" in spec || "create" in spec)))
      throw new TypeError("Invalid resource ownership");
    const parent = spec.ownership === "operation" ? targets.get(spec.target) : undefined;
    if (spec.ownership === "operation" && (!parent || parent.returning || !spec.target.active ||
        (parent.scope === "stage" && this.kind !== "stage"))) throw new Error("Invalid operation target");
    if (spec.ownership !== "borrowed" && (!spec.cleanup || Object.entries(spec.cleanup).some(([phase, action]) =>
      !["stop", "confirm", "collect", "release"].includes(phase) || typeof action !== "function")))
      throw new TypeError("Invalid resource cleanup");
    if (spec.ownership === "operation" && (typeof spec.control !== "function" || typeof spec.start !== "function"))
      throw new TypeError("Invalid operation control");
    if (spec.recovery && spec.ownership === "borrowed") throw new TypeError("Borrowed targets cannot be reclaimed");
    this.keys.add(key);
    let journal: Awaited<ReturnType<typeof trackResource>>;
    const create = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (spec.recovery) {
        journal = await trackResource(spec.recovery, scope, spec.ownership);
        if (signal.aborted) {
          await journal?.finish();
          signal.throwIfAborted();
        }
      }
      return spec.ownership === "owned" ? spec.create(signal)
        : spec.ownership === "operation" ? spec.start(signal) : spec.acquire(signal);
    };
    const opening = (async () => {
      if (spec.ownership === "operation") {
        if (!await spec.control(this.signal) || parent?.returning || !spec.target.active)
          throw new Error("External operation control unconfirmed");
        this.assertOpen();
      }
      let value: T;
      const pooled = scope === "worker" || scope === "run";
      if (pooled) {
        if (!this.shared || spec.ownership === "operation") throw new Error("Invalid shared resource");
        value = await this.shared({ key: spec.key, scope, create, async dispose(item, signal) {
          const failures: unknown[] = [];
          await runCleanup(actionsFor(spec, item), () => ({ signal, reason: "completed", remainingMs: () => signal.aborted ? 0 : Infinity }),
            (event, error) => { if (event.status !== "completed") failures.push(error); });
          if (failures.length) throw new AggregateError(failures, "Shared cleanup failed");
          await journal?.finish();
        } });
      } else value = await create(this.signal);
      // A handoff after expiry gets a bounded orphan reaper. It never prolongs the attempt.
      const orphan = this.signal.aborted && this.context("release").signal.aborted
        ? new CleanupBudget(1000) : undefined;
      const state: TargetState = { scope: this.kind, returning: false, children: new Set(), opening: new Set() };
      let active = true;
      let released: Promise<void> | undefined;
      const lease: ResourceLease<T> = {
        value, get active() { return active; },
        release: () => released ??= (async () => {
          state.returning = true;
          if (state.opening.size) await Promise.allSettled([...state.opening]);
          await Promise.allSettled([...state.children].map(child => child.release()));
          active = false;
          targets.delete(lease);
          const failures: unknown[] = [];
          if (!pooled) await runCleanup(actionsFor(spec, value), phase => ({ ...(orphan?.context("cancelled", phase) ?? this.context(phase)), ...(journal && { resource: journal.identity }) }), (event, error) => {
            this.observe(event, error);
            if (event.phase !== "collect" && event.status !== "completed") failures.push(error);
          });
          if (!pooled && journal && !failures.length) {
            try { await journal.finish(); }
            catch (cause) {
              failures.push(cause);
              this.observe({ id: spec.key + ".journal", phase: "release", status: "unconfirmed", durationMs: 0 }, cause);
            }
          }
          if (pooled) this.returnLease?.({ key: spec.key, scope }, true);
          parent?.children.delete(lease);
          this.leases.delete(lease);
          if (failures.length) throw new AggregateError(failures, "Resource cleanup failed: " + key);
        })(),
      };
      this.leases.add(lease);
      targets.set(lease, state);
      parent?.children.add(lease);
      if (this.signal.aborted || this.closing || parent?.returning) {
        await lease.release();
        this.assertOpen();
        throw new Error("Operation target is closing");
      }
      return lease;
    })();
    this.inflight.add(opening);
    parent?.opening.add(opening);
    try { return await opening; }
    finally { this.inflight.delete(opening); parent?.opening.delete(opening); }
  }

  close(): Promise<void> {
    return this.closing ??= Promise.resolve().then(async () => {
      await runCleanup(this.planActions, this.context, this.observe);
      const leases = [...this.leases].reverse();
      const releases = leases.map(lease => lease.release());
      await Promise.allSettled([...this.inflight, ...releases]);
      this.planActions.length = 0;
      this.keys.clear();
    });
  }
}

/** Direct SDK calls without a protocol still share one deadline across nested operations. */
export function operationResources(signal: AbortSignal, resources?: ResourceScopeManager): ResourceScopeManager {
  if (resources) return resources;
  let budget: CleanupBudget | undefined;
  return new ResourceScope("stage", signal, phase =>
    (budget ??= new CleanupBudget(DEFAULT_CLEANUP_TIMEOUT_MS)).context(signal.aborted ? "cancelled" : "completed", phase),
    () => { /* Explicit release propagates cleanup failures to the standalone caller. */ });
}
