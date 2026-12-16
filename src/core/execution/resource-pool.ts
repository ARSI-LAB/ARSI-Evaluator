import type { ResourceDeclaration, ResourceHandle } from "../contracts/resources.js";
import { bounded } from "./bounded.js";

type Release = (signal: AbortSignal) => Promise<void>;

type Entry = {
  value: Promise<unknown>;
  dispose(signal: AbortSignal): Promise<void>;
  queue: Promise<void>;
};

function resourceKey(spec: Pick<ResourceHandle<unknown>, "scope" | "key">) {
  if (typeof spec.key !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(spec.key)) throw new TypeError("Invalid resource key");
  return (spec.scope ?? "attempt") + ":" + spec.key;
}

export function validateResources(declarations: readonly ResourceDeclaration[]): void {
  if (!Array.isArray(declarations)) throw new TypeError("Expected shared resource declarations");
  const names = new Set<string>();
  for (const spec of declarations) {
    const name = resourceKey(spec);
    if (names.has(name) || Object.keys(spec).some(key => !["key", "scope", "sharing", "state"].includes(key)) ||
        !["run", "worker"].includes(spec.scope) ||
        !["shared", "exclusive"].includes(spec.sharing) || !["recreatable", "stateful"].includes(spec.state))
      throw new TypeError("Invalid or duplicate shared resource declaration: " + name);
    names.add(name);
  }
}

/** Local workers belong to one run. A process-per-attempt remote backend cannot promise sharing. */
export class ResourcePool {
  private readonly entries = new Map<string, Entry>();
  private readonly closing = new AbortController();
  private readonly signal: AbortSignal;
  private drain?: Promise<void>;
  private readonly declared: Map<string, ResourceDeclaration & { index: number }>;

  constructor(declarations: readonly ResourceDeclaration[], parent: AbortSignal) {
    validateResources(declarations);
    this.declared = new Map(declarations.map((item, index) => [resourceKey(item), { ...item, index }]));
    this.signal = AbortSignal.any([parent, this.closing.signal]);
  }

  private shared<T>(key: string, spec: ResourceHandle<T>): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      const value = Promise.resolve().then(() => {
        this.signal.throwIfAborted();
        return spec.create(this.signal);
      });
      entry = { value, queue: Promise.resolve(), dispose: async signal => {
        // A late allocation still gets released even if the caller's cleanup budget has expired.
        const result = await value.then(resource => ({ resource }), () => undefined);
        if (result) await spec.dispose(result.resource, signal.aborted ? AbortSignal.timeout(60_000) : signal);
      } };
      this.entries.set(key, entry);
      void value.catch(() => { if (this.entries.get(key) === entry) this.entries.delete(key); });
    }
    return entry;
  }

  attempt(signal: AbortSignal, defer: (dispose: Release) => void, releaseLate: (dispose: Release, label: string) => Promise<void>) {
    const held = new Set<string>();
    const leases: Array<() => void> = [];
    const finished = new AbortController();
    let lastExclusive = -1;
    let usingShared = false;
    const acquire = async <T>(spec: ResourceHandle<T>): Promise<T> => {
      const name = resourceKey(spec);
      const active = AbortSignal.any([signal, this.signal, finished.signal]);
      active.throwIfAborted();
      if (held.has(name)) throw new TypeError("Already acquired resource: " + name);
      held.add(name);
      if (spec.scope === undefined || spec.scope === "attempt") {
        const resource = await spec.create(active);
        const release: Release = cleanup => spec.dispose(resource, cleanup);
        if (active.aborted) {
          await releaseLate(release, "Late resource " + spec.key + ": ");
          active.throwIfAborted();
        }
        defer(release);
        return resource;
      }
      const declaration = this.declared.get(name);
      if (!declaration) throw new TypeError("Undeclared shared resource: " + name);
      usingShared = true;
      // A consistent ordering prevents circular waits when attempts need several leases.
      if (declaration.sharing === "exclusive" && declaration.index <= lastExclusive)
        throw new TypeError("Acquire exclusive resources in declaration order: " + name);
      const entry = this.shared(name, spec);
      if (declaration.sharing === "exclusive") {
        lastExclusive = declaration.index;
        const previous = entry.queue;
        const lease = Promise.withResolvers<void>();
        entry.queue = previous.then(() => lease.promise);
        // Queue cancellation must not let a successor pass an existing holder.
        try {
          await bounded(() => previous, active);
          active.throwIfAborted();
          leases.push(lease.resolve);
        } catch (error) { lease.resolve(); throw error; }
      }
      // The key and declaration identify the allocator shared by all attempts of the same protocol.
      return await bounded(() => entry.value, active) as T;
    };
    return { acquire, release: (reusable: boolean) => {
      finished.abort();
      // The next owner must never observe a resource whose cleanup is still uncertain.
      if (usingShared && !reusable) this.closing.abort(new Error("Shared resource cleanup unconfirmed"));
      for (const unlock of leases.splice(0).reverse()) unlock();
    } };
  }

  close(timeoutMs = 60_000): Promise<void> {
    this.closing.abort();
    return this.drain ??= this.release(timeoutMs);
  }

  private async release(timeoutMs: number) {
    const errors: unknown[] = [];
    for (const entry of [...this.entries.values()].reverse()) {
      const cleanup = AbortSignal.timeout(timeoutMs);
      try { await bounded(() => entry.dispose(cleanup), cleanup); }
      catch (error) { errors.push(error); }
    }
    this.entries.clear();
    if (errors.length) throw new AggregateError(errors, "Shared resource cleanup failed");
  }
}
