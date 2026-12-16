import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { TaskSource, EvaluationProtocol, ProtocolContext } from "../../src/core/contracts/protocol.js";
import { executeAttempt } from "../../src/core/execution/attempt.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { assertAttemptRecord } from "../../src/core/results/record-validation.js";

const source = { source: "fixture", revision: "1", files: [], metadata: null };
const job = { runId: "r", attemptId: "a", taskId: "one", configFingerprint: "locked", ref: { id: "one", recordKey: 1 } };
const benchmark: TaskSource = {
  async resolveSource() { return source; },
  async *enumerate() { yield job.ref; },
  async prepare(ref) { return { id: ref.id }; },
};
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function attempt(work: (context: ProtocolContext) => Promise<unknown>, controller = new AbortController()) {
  const root = await mkdtemp(join(tmpdir(), "protocol-"));
  roots.push(root);
  const protocol: EvaluationProtocol = {
    version: "1", layoutVersion: 1, root: "samples",
    recovery: () => "resume", subject: () => "test", parseTask: value => value,
    execute: (_, context) => work(context),
    codec: { schema: "fixture.result", version: 1, parse(value) {
      if (typeof value !== "string") throw new Error("Invalid result");
      return value;
    } },
    assess: () => ({ status: "valid" }),
  };
  const outcome = await executeAttempt(onDemand(job), { protocol, benchmark,
    protocolIdentity: { name: "test", subject: "test", version: "1", root: "samples", recovery: "resume",
      layoutVersion: 1, resultSchema: "fixture.result", resultVersion: 1 },
    domain: new Map(), environment: { async prepare() { throw new Error("unexpected"); } },
    store: { async snapshot() { throw new Error("unexpected"); } } },
    { root, agent: join(root, "agent"), verifier: join(root, "verifier"), artifacts: join(root, "artifacts") },
    source, controller.signal, { timeoutSeconds: 5, cleanupTimeoutMs: 500, started: performance.now(),
      startedAt: new Date().toISOString(), sensitiveValues: ["fixture-secret"] });
  assertAttemptRecord(outcome.record);
  return { ...outcome, root };
}

test("cancellation seals evidence before returning, releases resources in reverse order and ignores late completion", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const finish = Promise.withResolvers<string>();
  let late: ProtocolContext | undefined;
  const { record, root } = await attempt(async context => {
    late = context;
    context.resources.defer(async () => { events.push("first"); });
    context.resources.defer(async () => { events.push("second"); });
    controller.abort();
    return finish.promise;
  }, controller);
  expect(events).toEqual(["second", "first"]);
  expect(() => late?.evidence.write("late.json", "too late")).toThrow();
  finish.resolve("late");
  expect(await readdir(root)).toEqual([]);
  expect(record.executionStatus).toBe("cancelled");
  expect(record.assessment?.status).toBe("unavailable");
});

test("a cleanup error preserves the result and blocks capacity reuse", async () => {
  const { record } = await attempt(async context => {
    context.resources.defer(async () => { throw new Error("unclean"); });
    return "answer";
  });
  expect(record.cleanupStatus).toBe("unconfirmed");
  expect(record.assessment).toEqual({ status: "valid" });
  expect(record.result?.payload).toBe("answer");
});

test.each([42, "fixture-secret"])("rejects malformed or sensitive results", async value => {
  const { record } = await attempt(async () => value);
  expect(record.executionStatus).toBe("failed");
  expect(JSON.stringify(record)).not.toContain("fixture-secret");
});

test("case-folded evidence collisions cannot overwrite the original artifact", async () => {
  const { record, files } = await attempt(async context => {
    await context.evidence.write("first.json", "ok");
    await context.evidence.write("FIRST.json", "collision");
    return "unreachable";
  });
  expect(record.executionStatus).toBe("failed");
  expect(files.files).toMatchObject([{ path: "first.json", size: 2 }]);
});
