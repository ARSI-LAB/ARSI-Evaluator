import { expect, test, vi } from "vitest";
import { ResourcePool } from "../../src/core/execution/resource-pool.js";
import type { ResourceDeclaration, ResourceHandle } from "../../src/core/contracts/resources.js";

const service: ResourceDeclaration = { key: "listener", scope: "run", sharing: "exclusive", state: "recreatable" };
const worker: ResourceDeclaration = { ...service, scope: "worker" };
const signal = new AbortController().signal;

function fixture(declarations: ResourceDeclaration[] = [service]) {
  const pool = new ResourcePool(declarations, signal);
  const events: string[] = [];
  const handle = (item: ResourceDeclaration): ResourceHandle<object> => ({
    scope: item.scope, key: item.key,
    async create() { events.push("open:" + item.scope); return {}; },
    async dispose() { events.push("close:" + item.scope); },
  });
  const unexpected = () => { throw new Error("Expected a shared handle"); };
  const attempt = (active = signal) => pool.attempt(active, unexpected, unexpected);
  return { attempt, events, handle, pool };
}

test("shared requests coalesce in each scope and close once in reverse order", async () => {
  const { attempt, events, handle, pool } = fixture([service, worker].map(item => ({ ...item, sharing: "shared" })));
  const a = attempt(), b = attempt();
  const [x, y, z] = await Promise.all([a.acquire(handle(service)), b.acquire(handle(service)), b.acquire(handle(worker))]);
  expect(x).toBe(y);
  expect(z).not.toBe(y);
  a.release(true);
  b.release(true);
  await Promise.all([pool.close(), pool.close()]);
  expect(events).toEqual(["open:run", "open:worker", "close:worker", "close:run"]);
  await expect(attempt().acquire(handle(service))).rejects.toThrow();
});

test("exclusive acquisition is FIFO, cancelling a waiter never unlocks its predecessor", async () => {
  const { attempt, handle, pool } = fixture();
  const cancel = new AbortController();
  const first = attempt(), second = attempt(cancel.signal), third = attempt(), fourth = attempt();
  const resource = await first.acquire(handle(service));
  const waiting = second.acquire(handle(service));
  const order: string[] = [];
  const next = third.acquire(handle(service)).then(value => { order.push("third"); return value; });
  const last = fourth.acquire(handle(service)).then(value => { order.push("fourth"); return value; });
  cancel.abort();
  await expect(waiting).rejects.toThrow();
  second.release(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(order).toEqual([]);
  first.release(true);
  expect(await next).toBe(resource);
  expect(order).toEqual(["third"]);
  third.release(true);
  expect(await last).toBe(resource);
  fourth.release(true);
  expect(order).toEqual(["third", "fourth"]);
  await pool.close();
});

test("uncertain cleanup stops all waiting and new owners before releasing a lease", async () => {
  const { attempt, handle, pool, events } = fixture();
  const first = attempt();
  await first.acquire(handle(service));
  const waiting = attempt().acquire(handle(service));
  first.release(false);
  await expect(waiting).rejects.toThrow(/unconfirmed/);
  await expect(attempt().acquire(handle(service))).rejects.toThrow(/unconfirmed/);
  await pool.close();
  expect(events).toEqual(["open:run", "close:run"]);
});

test("failed allocation can be retried by a new owner", async () => {
  const { attempt, handle, pool, events } = fixture();
  const first = attempt();
  await expect(first.acquire({ ...handle(service), async create() { throw new Error("offline"); } })).rejects.toThrow("offline");
  first.release(true);
  const second = attempt();
  await second.acquire(handle(service));
  second.release(true);
  await pool.close();
  expect(events).toEqual(["open:run", "close:run"]);
});

test("undeclared resources and lock inversion are rejected before waiting", async () => {
  const { attempt, handle, pool } = fixture([service, worker]);
  const owner = attempt();
  await owner.acquire(handle(worker));
  await expect(owner.acquire(handle(service))).rejects.toThrow(/order/);
  await expect(owner.acquire({ ...handle(service), key: "unregistered" })).rejects.toThrow(/Undeclared/);
  owner.release(true);
  await pool.close();
});

test("private handles are attempt-owned and allocations that finish after cancellation are still disposed", async () => {
  const { pool, handle, events } = fixture([]);
  const controller = new AbortController();
  const first = pool.attempt(controller.signal, () => { throw new Error("Cancelled handles cannot transfer ownership"); },
    release => release(signal));
  const allocated = Promise.withResolvers<object>();
  const spec = handle(service);
  const waiting = first.acquire({ key: spec.key, create: () => allocated.promise, dispose: spec.dispose });
  controller.abort();
  allocated.resolve({});
  await expect(waiting).rejects.toThrow();
  expect(events).toEqual(["close:run"]);
  await pool.close();
});

test("one failed close does not stop the remaining resources from being released", async () => {
  const { pool, attempt, handle, events } = fixture([service, worker]);
  const owner = attempt();
  await owner.acquire(handle(service));
  await owner.acquire({ ...handle(worker), async dispose() { throw new Error("worker did not stop"); } });
  owner.release(true);
  await expect(pool.close()).rejects.toThrow(/cleanup failed/);
  expect(events).toEqual(["open:run", "open:worker", "close:run"]);
});

test("run cancellation does not reset the cleanup clock after an attempt drains", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const pool = new ResourcePool([service], controller.signal, 1000);
    const holder = pool.attempt(signal, () => {}, async () => {});
    await holder.acquire({ ...service, async create() { return 1; }, async dispose() {} });
    controller.abort();
    await vi.advanceTimersByTimeAsync(1001);
    holder.release(false);
    await expect(pool.close(1000)).rejects.toThrow("Shared resource cleanup failed");
  } finally { vi.useRealTimers(); }
});
