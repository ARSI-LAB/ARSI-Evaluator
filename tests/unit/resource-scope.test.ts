import { expect, test, vi } from "vitest";
import { CleanupBudget, runCleanup } from "../../src/core/resources/cleanup.js";
import { operationResources, ResourceScope } from "../../src/core/resources/scope.js";
import type { CleanupEvent, CleanupPhase } from "../../src/core/contracts/resources.js";

function fixture() {
  const events: CleanupEvent[] = [];
  const budget = new CleanupBudget(300);
  const context = (phase: CleanupPhase) => budget.context("cancelled", phase);
  const observe = (event: CleanupEvent) => events.push(event);
  return { context, events, observe, stage: new ResourceScope("stage", budget.signal, context, observe) };
}

test("failure skips unsafe exports but leaves release and independent branches runnable", async () => {
  const { stage, events } = fixture();
  const calls: string[] = [];
  stage.plan([
    { id: "check", phase: "confirm", async run() { throw new Error("alive"); } },
    { id: "copy", phase: "collect", requires: ["check"], async run() { calls.push("copy"); } },
    { id: "close", phase: "release", after: ["copy"], async run() { calls.push("close"); } },
    { id: "other", phase: "release", async run() { calls.push("other"); } },
  ]);
  await Promise.all([stage.close(), stage.close()]);
  expect(calls).toEqual(["other", "close"]);
  expect(events).toContainEqual(expect.objectContaining({ id: "copy", blockedBy: "check", status: "skipped" }));
  expect(() => stage.plan([])).toThrow(/closing/);
});

test("reject invalid graphs and ambiguous ownership before execution", async () => {
  const { stage } = fixture();
  expect(() => stage.plan([{ id: "a", phase: "stop", after: ["a"], async run() {} }])).toThrow(/cyclic/);
  await expect(stage.acquire({ ownership: "borrowed", key: "npu", async acquire() { return 0; },
    ...{ dispose() { throw new Error("forbidden"); } } })).rejects.toThrow(/ownership/);
});

test("operation loses control without stopping the borrowed target", async () => {
  const { stage, events } = fixture();
  let control = true, returned = 0, stopped = 0;
  const service = await stage.acquire({ ownership: "borrowed", key: "service", async acquire() { return 1; },
    async returnLease() { returned++; } });
  await stage.acquire({ ownership: "operation", key: "capture", target: service, async control() { return control; },
    async start() { return 1; }, cleanup: { async stop() { stopped++; } } });
  control = false;
  await stage.close();
  expect({ returned, stopped }).toEqual({ returned: 1, stopped: 0 });
  expect(events.some(event => event.status === "failed")).toBe(true);
});

test("explicit release and stage closure share a single cleanup", async () => {
  const { stage } = fixture();
  const order: string[] = [];
  const resource = await stage.acquire({ ownership: "owned", key: "session", async create() { return 1; },
    cleanup: { async stop() { order.push("stop"); }, async confirm() { order.push("confirm"); },
      async collect() { throw new Error("export"); }, async release() { order.push("release"); } } });
  await Promise.all([resource.release(), stage.close()]);
  expect(order).toEqual(["stop", "confirm", "release"]);
});

test("a stuck branch does not block unrelated disposal", async () => {
  const { context, observe, events } = fixture();
  await runCleanup([{ id: "stuck", phase: "confirm", run: () => new Promise(() => {}) },
    { id: "release", phase: "release", async run() {} }], context, observe);
  expect(events.map(event => event.status)).toEqual(["completed", "timed-out"]);
});

test.each([false, true])("late file handles cannot change published copies (shared root %s)", async shared => {
  const { open, mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { workspace } = await import("../../src/core/artifacts/sealing.js");
  const target = await mkdtemp(join(tmpdir(), "sealed-"));
  const parent = shared ? await mkdtemp(join(tmpdir(), "worker-")) : undefined;
  const work = await workspace(target, { runId: "r", unitId: "u", attemptId: "a" }, parent);
  if (parent) expect(work.root.startsWith(parent)).toBe(true);
  const fd = await open(join(work.root, "sample"), "w");
  try {
    await fd.write("finished");
    await work.publish(["sample"], false);
    await fd.write("late");
    expect(await readFile(join(target, "sample"), "utf8")).toBe("finished");
  } finally {
    await fd.close();
    if (parent) await rm(parent, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test("two ordered 33 second releases fit a single default cleanup budget", async () => {
  vi.useFakeTimers();
  try {
    const resources = operationResources(new AbortController().signal);
    const remaining: number[] = [];
    const acquire = (key: string) => resources.acquire({
      key, ownership: "owned", async create() { return key; },
      cleanup: { async release(_, context) {
        await new Promise<void>(resolve => setTimeout(resolve, 33_000));
        remaining.push(context.remainingMs());
      } },
    });
    const first = await acquire("first");
    const second = await acquire("second");
    const done = first.release().then(() => second.release());
    await vi.advanceTimersByTimeAsync(66_000);
    await done;
    expect(remaining).toEqual([87_000, 54_000]);
  } finally { vi.useRealTimers(); }
});

test("returning an attempt lease closes active stage operations before returning the target", async () => {
  const { context, observe, stage } = fixture();
  const attempt = new ResourceScope("attempt", new AbortController().signal, context, observe);
  const events: string[] = [];
  const target = await attempt.acquire({ key: "service", ownership: "borrowed",
    async acquire() { return "address"; }, async returnLease() { events.push("return"); } });
  await stage.acquire({ key: "capture", target, ownership: "operation", async control() { return target.active; },
    async start() { return "capture-id"; }, cleanup: { async stop(id) { events.push(id); } } });
  await target.release();
  await Promise.all([stage.close(), attempt.close()]);
  expect(events).toEqual(["capture-id", "return"]);
  expect(target.active).toBe(false);
});
