import { executionAccess } from "../../src/core/validation/environment-access.js";
import { tokenMeters } from "../../src/core/results/meters.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { UnitSource, EvaluationProtocol, ProtocolContext } from "../../src/core/contracts/protocol.js";
import { executeAttempt } from "../../src/core/execution/attempt.js";
import { onDemand } from "../../src/core/preparation/task-preparation.js";
import { assertAttemptRecord } from "../../src/core/results/record-validation.js";
import { startTiming } from "../../src/runtimes/shared/request-timing.mjs";

const source = { source: "fixture", revision: "1", files: [], metadata: null };
const job = { runId: "r", attemptId: "a", unitId: "one", configFingerprint: "locked", ref: { id: "one", recordKey: 1 } };
const benchmark: UnitSource = {
  async resolveSource() { return source; },
  async *enumerate() { yield job.ref; },
  async prepare(ref) { return { id: ref.id }; },
};
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function attempt(work: (context: ProtocolContext) => Promise<unknown>, controller = new AbortController(),
  overrides: Partial<Pick<EvaluationProtocol, "deadline" | "assess" | "codec">> = {},
  storage: { local?: boolean; receiver?: boolean } = {}) {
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
    ...overrides,
  };
  const outcome = await executeAttempt(onDemand(job), { protocol, benchmark,
    protocolIdentity: { name: "test", subject: "test", version: "1", root: "samples", recovery: "resume",
      layoutVersion: 1, resultSchema: "fixture.result", resultVersion: 1 },
    domain: new Map(), environment: { async prepare() { throw new Error("unexpected"); } },
    store: { supportsInlineObservations: storage.local === true, async snapshot() { throw new Error("unexpected"); } } },
    { root },
    source, controller.signal, { timeoutSeconds: 5, cleanupTimeoutMs: 500, started: performance.now(),
      ...(storage.receiver !== undefined && { receiverSupportsInlineObservations: storage.receiver }),
      startedAt: new Date().toISOString(), sensitiveValues: ["fixture-secret"] });
  assertAttemptRecord(outcome.record);
  return { ...outcome, root };
}

test.each([
  { local: true, inline: true }, { local: true, receiver: true, inline: true },
  { local: true, receiver: false, inline: false }, { local: false, receiver: true, inline: false },
])("observation storage requires support at both ends ($local / $receiver)", async storage => {
  const { files, record } = await attempt(async context => {
    startTiming("pi", context.observeModelRequest!).finish("completed");
    return "answer";
  }, undefined, {}, storage);
  expect(record.executionStatus).toBe("completed");
  expect(!!files.inlineObservations).toBe(storage.inline);
  expect(files.files.some(item => item.kind === "runtime-observations")).toBe(!storage.inline);
});

test("cancellation seals evidence before returning, releases resources in dependency order and ignores late completion", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const finish = Promise.withResolvers<string>();
  let late: ProtocolContext | undefined;
  const { record, root } = await attempt(async context => {
    late = context;
    context.resources.plan([
      { id: "first", phase: "release", after: ["second"], async run() { events.push("first"); } },
      { id: "second", phase: "release", async run() { events.push("second"); } },
    ]);
    controller.abort();
    return finish.promise;
  }, controller);
  expect(events).toEqual(["second", "first"]);
  expect(() => late?.evidence.write("late.json", "too late")).toThrow();
  expect(() => late?.evidence.account(tokenMeters({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    cost: null, currency: null, complete: true }))).toThrow("Attempt is closed");
  finish.resolve("late");
  expect(await readdir(root)).toEqual([]);
  expect(record.executionStatus).toBe("cancelled");
  expect(record.cleanupStatus).toBe("unconfirmed");
  expect(record.accounting).toBeUndefined();
  expect(record.assessment?.status).toBe("unavailable");
});

test("a cleanup error preserves the result and blocks capacity reuse", async () => {
  const { record } = await attempt(async context => {
    context.resources.plan([{ id: "fail", phase: "release", async run() { throw new Error("unclean"); } }]);
    return "answer";
  });
  expect(record.cleanupStatus).toBe("unconfirmed");
  expect(record.assessment).toEqual({ status: "valid" });
  expect(record.result?.payload).toBe("answer");
});

test.each([
  { mode: "enabled", partial: "partial", addition: "interrupted", calls: 1, accepted: true },
  { mode: "disabled", partial: "partial", addition: "ignored", calls: 0, accepted: false },
  { mode: "malformed input", partial: 42, addition: "ignored", calls: 0, accepted: false },
  { mode: "sensitive input", partial: "fixture-secret", addition: "ignored", calls: 0, accepted: false },
  { mode: "sensitive output", partial: "partial", addition: "fixture-secret", calls: 1, accepted: false },
  { mode: "conflicting verdict", partial: "partial", addition: "pass", calls: 1, accepted: false },
])("only validated evidence can supplement a timeout, without rescoring ($mode)",
  async ({ mode, partial, addition, calls, accepted }) => {
    const decision = { status: "valid" as const, score: 0 };
    const assess = vi.fn(() => decision);
    const withEvidence = vi.fn(() => {
      decision.score = 1; // A domain may reuse its own objects after returning them.
      return addition;
    });
    const deadline = vi.fn(() => ({ code: "UNIT_TIMEOUT" as const, result: "timeout", ...(mode !== "disabled" && { withEvidence }) }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { record } = await attempt(async context => {
        context.resources.plan([{ id: "partial", phase: "collect", async run() { context.evidence.retain(partial); } }]);
        vi.advanceTimersByTime(5_001);
        const failure = context.deadlineFailure;
        if (failure) failure.message = "changed by protocol";
        context.signal.throwIfAborted();
      }, new AbortController(), {
        deadline, assess,
        codec: {
          schema: "fixture.result", version: 1,
          parse(value) {
            if (typeof value !== "string") throw new TypeError("Expected text");
            return value;
          },
          validateAssessment(value, decision) {
            if (value === "pass" && decision.status === "valid" && decision.score !== 1) throw new TypeError("Wrong score");
          },
        },
      });
      expect(deadline).toHaveBeenCalledTimes(1);
      expect(assess).toHaveBeenCalledTimes(1);
      expect(withEvidence).toHaveBeenCalledTimes(calls);
      expect(record).toMatchObject({ executionStatus: "timed-out", cleanupStatus: "cleaned", assessment: { status: "valid", score: 0 },
        result: { payload: accepted ? "interrupted" : "timeout" } });
      expect(record.errors.map(error => error.code)).toEqual(accepted || mode === "disabled"
        ? ["UNIT_TIMEOUT"] : ["UNIT_TIMEOUT", "ARTIFACT_COLLECTION_INCOMPLETE"]);
      expect(JSON.stringify(record)).not.toMatch(/fixture-secret|changed by protocol/);
    } finally { vi.useRealTimers(); }
  },
);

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

test("a verification stage name does not grant public requests access to private service images", async () => {
  const { record } = await attempt(async context => {
    const build = { visibility: "verifier" as const, context: "hidden", dockerfile: "Dockerfile", sourceHash: "secret" };
    await expect(context.environments.acquire({ stage: "verify", access: executionAccess, spec: {
      workdir: "/work", initialFiles: [], image: null, runtime: [],
      services: { worker: { image: null, build, properties: {} } },
    } })).rejects.toThrow("private materials");
    return "answer";
  });
  expect(record.executionStatus).toBe("completed");
});
