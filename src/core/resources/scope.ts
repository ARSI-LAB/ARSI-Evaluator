import type { CleanupContext, CleanupEvent, CleanupPhase, CleanupAction, ResourceDefinition, ResourceLease,
  ResourceScopeManager, ResourceHandle } from "../contracts/resources.js";
import { CleanupBudget, runCleanup, validateCleanup } from "./cleanup.js";

type Context = (phase: CleanupPhase) => CleanupContext;
type Observe = (event: CleanupEvent, error?: unknown) => void;
type Shared = <T>(spec: ResourceHandle<T>) => Promise<T>;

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
          (!spec.target.active || !await spec.control())) throw new Error("External operation control unconfirmed");
        await run(value, active);
      } });
  }
  return actions;
}

export class ResourceScope implements ResourceScopeManager {
  private closing?: Promise<void>;
  private readonly keys = new Set<string>();
  private readonly leases = new Set<ResourceLease<unknown>>();
  private readonly dependents = new Map<ResourceLease<unknown>, Set<ResourceLease<unknown>>>();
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
    if (spec.ownership === "operation" && (!spec.target.active || !await spec.control()))
      throw new Error("External operation control unconfirmed");
    this.assertOpen();
    this.keys.add(key);
    const create = (signal: AbortSignal) => spec.ownership === "owned" ? spec.create(signal)
      : spec.ownership === "operation" ? spec.start(signal) : spec.acquire(signal);
    const opening = (async () => {
      let value: T;
      const pooled = scope === "worker" || scope === "run";
      if (pooled) {
        if (!this.shared || spec.ownership === "operation") throw new Error("Invalid shared resource");
        value = await this.shared({ key: spec.key, scope, create, async dispose(item, signal) {
          const failures: unknown[] = [];
          await runCleanup(actionsFor(spec, item), () => ({ signal, reason: "completed", remainingMs: () => signal.aborted ? 0 : Infinity }),
            (event, error) => { if (event.status !== "completed") failures.push(error); });
          if (failures.length) throw new AggregateError(failures, "Shared cleanup failed");
        } });
      } else value = await create(this.signal);
      // A handoff after expiry gets a bounded orphan reaper. It never prolongs the attempt.
      const orphan = this.signal.aborted && this.context("release").signal.aborted
        ? new CleanupBudget(1000) : undefined;
      let released: Promise<void> | undefined;
      const lease: ResourceLease<T> = {
        value, get active() { return !released; },
        release: () => released ??= (async () => {
          const children = this.dependents.get(lease);
          if (children) await Promise.allSettled([...children].map(child => child.release()));
          const failures: unknown[] = [];
          if (!pooled) await runCleanup(actionsFor(spec, value), phase => orphan?.context("cancelled", phase) ?? this.context(phase), (event, error) => {
            this.observe(event, error);
            if (event.phase !== "collect" && event.status !== "completed") failures.push(error);
          });
          if (pooled) this.returnLease?.({ key: spec.key, scope }, true);
          this.leases.delete(lease);
          if (failures.length) throw new AggregateError(failures, "Resource cleanup failed: " + key);
        })(),
      };
      this.leases.add(lease);
      if (spec.ownership === "operation") {
        const operations = this.dependents.get(spec.target) ?? new Set<ResourceLease<unknown>>();
        operations.add(lease);
        this.dependents.set(spec.target, operations);
      }
      if (this.signal.aborted || this.closing) {
        await lease.release();
        this.assertOpen();
      }
      return lease;
    })();
    this.inflight.add(opening);
    try { return await opening; }
    finally { this.inflight.delete(opening); }
  }

  close(): Promise<void> {
    return this.closing ??= Promise.resolve().then(async () => {
      await runCleanup(this.planActions, this.context, this.observe);
      const leases = [...this.leases].reverse();
      await Promise.allSettled(leases.filter(lease => !this.dependents.has(lease)).map(lease => lease.release()));
      const releases = leases.filter(lease => this.dependents.has(lease)).map(lease => lease.release());
      await Promise.allSettled([...this.inflight, ...releases]);
      this.planActions.length = 0;
      this.keys.clear();
    });
  }
}
