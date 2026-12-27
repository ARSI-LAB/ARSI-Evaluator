import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ProcessHandle } from "../../src/core/contracts/environment.js";
import type { ServiceBinding } from "../../src/core/contracts/plugin.js";
import { parseZCodeConfig, ZCodeSolver } from "../../src/domains/harness/solvers/zcode.js";
import { consumeZCode } from "../../src/runtimes/zcode/protocol.js";
import { attemptFactory, expectCliAbort } from "../fixtures/cli-protocol.js";

const secrets = ["fixture-service-secret", "fixture-relay-token"];
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const context = attemptFactory(roots, "zcode-protocol-");

async function* chunks(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part);
}

function processWith(output: string, code = 0): ProcessHandle {
  return { stdout: chunks(output), stderr: chunks(secrets.join(" ") + "\n"),
    done: Promise.resolve({ code, signal: null }), stop: vi.fn(async () => {}) };
}

const jsonl = (...events: object[]) => events.map(event => JSON.stringify(event) + "\n").join("");
const complete = { type: "turn.completed", payload: { resultType: "success" } };
const result = { type: "result", response: "答案 " + secrets.join(" "),
  usage: { inputTokens: 15, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 8, totalTokens: 23 } };

test("ZCode preserves the native stream and links file tool evidence in ATIF", async () => {
  const attempt = await context();
  const events = [
    { type: "model.streaming", payload: { kind: "tool_call", toolName: "Read", toolCallId: "r1", input: { file_path: "marker.txt" } } },
    { type: "tool.updated", payload: { kind: "result", toolCallId: "r1", result: { success: true, content: "marker", returnedBytes: 6 } } },
    complete, { ...result, response: "marker" },
  ];
  await consumeZCode(processWith(jsonl(...events)), attempt, secrets);
  const doc = JSON.parse(await readFile(join(attempt.paths.execution, "trajectory.json"), "utf8"));
  expect(doc.extra.native_events).toEqual(events);
  expect(doc.steps.find((step: { tool_calls?: unknown }) => step.tool_calls)).toMatchObject({
    tool_calls: [{ tool_call_id: "r1", function_name: "Read", arguments: { file_path: "marker.txt" } }],
    observation: { results: [{ source_call_id: "r1", content: "marker" }] },
  });
});

test("ZCode requires the parent session to complete after delegation", async () => {
  const events = [
    { type: "turn.started", sessionId: "parent" },
    { type: "turn.started", sessionId: "child" },
    { ...complete, sessionId: "child" },
  ];
  const parentDone = { ...complete, sessionId: "parent" };
  const solved = await consumeZCode(processWith(jsonl(...events, parentDone, result)), await context(), secrets);
  expect(solved.usage.totalTokens).toBe(23);
  await expect(consumeZCode(processWith(jsonl(...events, result)), await context(), secrets))
    .rejects.toMatchObject({ code: "SOLVER_RESULT_INCOMPLETE" });
});

test("ZCode reads the final response and redacts both credentials without adding cache counts twice", async () => {
  const attempt = await context();
  await expect(consumeZCode(processWith(jsonl(complete, result)), attempt, secrets)).resolves.toEqual({
    finalText: "答案 [redacted] [redacted]", usage: { inputTokens: 15, outputTokens: 8, totalTokens: 23,
      cacheReadTokens: 5, cacheWriteTokens: 2 },
  });
  for (const name of ["session.jsonl", "trajectory.json", "stderr.log"]) {
    const evidence = await readFile(join(attempt.paths.execution, name), "utf8");
    for (const secret of secrets) expect(evidence).not.toContain(secret);
  }
  await expect(consumeZCode(processWith(jsonl(complete, { type: "result", response: "" })), await context(), secrets))
    .resolves.toEqual({ finalText: "", usage: { inputTokens: null, outputTokens: null, totalTokens: null } });
});

test.each([
  [jsonl(complete, result), 1, "SOLVER_PROCESS_CRASHED"],
  [jsonl({ type: "turn.failed" }, result), 0, "SOLVER_RESULT_INCOMPLETE"],
  [jsonl({ type: "turn.completed", payload: { resultType: "cancelled" } }, result), 0, "SOLVER_RESULT_INCOMPLETE"],
  [jsonl(complete), 0, "SOLVER_RESULT_INCOMPLETE"],
  [jsonl(result), 0, "SOLVER_RESULT_INCOMPLETE"],
  [jsonl(complete, result, result), 0, "SOLVER_PROTOCOL_INVALID"],
  [jsonl(complete) + '{"type":"result"', 0, "SOLVER_PROTOCOL_INVALID"],
] as const)("ZCode rejects incomplete and failed streams (%#)", async (output, code, expected) => {
  const attempt = await context();
  const handle = processWith(output, code);
  await expect(consumeZCode(handle, attempt, secrets)).rejects.toMatchObject({ code: expected });
  expect(handle.stop).toHaveBeenCalledOnce();
  expect(await readFile(join(attempt.paths.execution, "trajectory.json"), "utf8")).toContain('"type":"error"');
});

test.each(["AbortError", "TimeoutError"])("ZCode stops the process and retains events on %s", async name => {
  await expectCliAbort(context, () => processWith(jsonl({ type: "turn.started" })),
    (handle, attempt) => consumeZCode(handle, attempt, secrets),
    () => new DOMException("stop attempt", name), "turn.started");
});

test("ZCode validates service settings without requiring credentials during preparation", async () => {
  const binding: ServiceBinding = {
    model: { name: "fixture", endpoint: "https://example.test/v1", api: "openai-completions", provider: null },
    auth: { value: "", reference: null },
  };
  expect(() => parseZCodeConfig({ mode: "plan" })).toThrow(/unknown field/u);
  expect(() => new ZCodeSolver({ ...binding, model: { ...binding.model, api: "google-generative-ai" } })).toThrow(/requires api/u);
  expect(() => new ZCodeSolver({ ...binding, model: { ...binding.model, contextWindow: 10 } })).not.toThrow();
  expect(await new ZCodeSolver(binding).runtimeInstallation(new AbortController().signal)).toMatchObject({ cacheName: "zcode-0.17.1" });
});
