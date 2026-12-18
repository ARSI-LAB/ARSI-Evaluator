import { testUnits } from "../fixtures/results/units.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { runEngine } from "../../src/application/run-engine.js";
import { runTask } from "../../src/core/execution/run-task.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { LocalScheduler } from "../../src/plugins/schedulers/local/scheduler.js";
import { source } from "../fixtures/engine/fakes.js";
import { measurementFixture } from "../fixtures/engine/inference.js";
import { storeRun } from "../fixtures/results/store-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function lateAllocation(kind: "environment" | "private", outcome: "ok" | "throw" | "block") {
  const root = await mkdtemp(join(tmpdir(), "late-release-"));
  const value = measurementFixture(root);
  cleanup.push(value.dispose, () => rm(root, { recursive: true, force: true }));
  const { components, config } = value;
  config.experiment.run.onError = "continue";
  config.experiment.run.timeoutSeconds = 0.3;
  components.scheduler = new LocalScheduler(1);
  components.benchmark.enumerate = async function* () {
    for (const id of ["a", "b"]) yield { id, recordKey: id };
  };
  const events: string[] = [];
  const allocate = async (signal: AbortSignal) => {
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    events.push("created");
  };
  const dispose = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    events.push("disposed");
    if (outcome === "throw") throw new Error("Release rejected");
    if (outcome === "block") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
  if (kind === "environment") {
    const prepare = components.environment.prepare.bind(components.environment);
    components.environment.prepare = async (...args) => {
      const session = await prepare(...args);
      if (events.length) return session;
      await allocate(args[3]);
      return { ...session, dispose };
    };
  } else {
    const execute = components.protocol.execute;
    components.protocol.execute = async (task, context) => {
      if (context.identity.unitId === "a") await context.resources.acquire({
        key: "private", ownership: "owned", create: allocate, cleanup: { release: (_, { signal }) => dispose(signal) },
      });
      return execute(task, context);
    };
  }
  return { ...value, root, events };
}

for (const kind of ["environment", "private"] as const) {
  test.each(["ok", "throw"] as const)(`late ${kind} release (%s) controls dispatch after timeout`, async outcome => {
    const value = await lateAllocation(kind, outcome);
    const { records, pendingUnitIds } = await runEngine({ ...value, signal: new AbortController().signal });
    expect(value.events).toEqual(["created", "disposed"]);
    expect(records[0]?.executionStatus).toBe("timed-out");
    if (outcome === "ok") {
      expect(records[0]?.cleanupStatus).toBe("cleaned");
      expect(records[1]?.executionStatus).toBe("completed");
    } else {
      expect(records[0]?.cleanupStatus).toBe("unconfirmed");
      expect(records[0]?.errors).toContainEqual(expect.objectContaining({ phase: "cleanup", code: "CLEANUP_FAILED" }));
      expect(pendingUnitIds).toEqual(["b"]);
    }
  });

  test(`blocked late ${kind} release has an independent deadline`, async () => {
    const { components, root, events } = await lateAllocation(kind, "block");
    await components.store.create(root, { ...storeRun, protocol: components.protocolIdentity, units: testUnits(["a"]) }, {});
    const job = { runId: storeRun.runId, configFingerprint: storeRun.configFingerprint, unitId: "a", attemptId: "attempt",
      ref: { id: "a", recordKey: "a" } };
    const record = await runTask(onDemand(job), components, source, new AbortController().signal,
      { timeoutSeconds: 0.3, cleanupTimeoutMs: 80 });
    expect(events).toEqual(["created", "disposed"]);
    expect(record.cleanupStatus).toBe("unconfirmed");
    expect(record.errors).toContainEqual(expect.objectContaining({ phase: "cleanup", code: "CLEANUP_TIMEOUT" }));
  });
}
