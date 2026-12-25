import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AttemptContext, ProcessHandle } from "../../src/index.js";
import type { AtifTrajectory } from "../../src/core/artifacts/atif.js";
import { consumeJiuwenswarm, parseJiuwenswarmEnvelope } from "../../src/runtimes/jiuwenswarm/protocol.js";

const roots: string[] = [];

async function context(name: string, signal = new AbortController().signal): Promise<AttemptContext> {
  const root = await mkdtemp(join(tmpdir(), `jiuwenswarm-protocol-${name}-`));
  roots.push(root);
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  await Promise.all(Object.values(paths).map(path => mkdir(path, { recursive: true })));
  return { key: { runId: "run", unitId: name, attemptId: "attempt" }, paths, signal };
}

async function* bytes(value: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(value, "utf8");
}

function processHandle(options: { stdout?: string; stderr?: string; code?: number | null; signal?: string | null } = {}) {
  let stopped = 0;
  const handle: ProcessHandle = {
    stdout: bytes(options.stdout ?? ""),
    stderr: bytes(options.stderr ?? ""),
    done: Promise.resolve({ code: options.code ?? 0, signal: options.signal ?? null }),
    async stop() {
      stopped++;
    },
  };
  return { handle, stopped: () => stopped };
}

function envelope(ok: boolean, events: unknown[]): string {
  return `${JSON.stringify({ ok, session_id: "s", request_id: "r", events })}\n`;
}

test("reports a missing requested tool even if the native loop returned an answer", async () => {
  const value = await context("missing-search");
  const message = "JiuwenSwarm: webSearch: enabled requires a native search tool with mcp: disabled";
  const stdout = envelope(true, []) + JSON.stringify({ evaluatorConfigurationError: message }) + "\n";
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 78 }).handle, value, "")).rejects.toMatchObject({
    code: "CONFIG_INVALID", message,
  });
});

function event(eventType: string, payload: Record<string, unknown>, ok = true): Record<string, unknown> {
  return { request_id: "r", channel_id: "process_cli", session_id: "s", payload: { event_type: eventType, ...payload }, agent_ref: null, metadata: {}, is_complete: false, ok };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("assembles delta and final text and maps usage counters", async () => {
  const value = await context("success");
  const stdout = envelope(true, [
    event("chat.delta", { delta: "答案是 " }),
    event("chat.delta", { content: "2" }),
    event("chat.final", { answer: "答案是 2" }),
    event("chat.usage_summary", { usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } }),
    { request_id: "r", channel_id: "process_cli", session_id: "s", payload: null, agent_ref: null, metadata: {}, is_complete: true, ok: true },
  ]);
  const process = processHandle({ stdout, stderr: "runtime started" });

  const result = await consumeJiuwenswarm(process.handle, value, "");

  expect(result).toEqual({ finalText: "答案是 2", usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } });
  expect(await readFile(join(value.paths.execution, "stderr.log"), "utf8")).toBe("runtime started");
  const records = (await readFile(join(value.paths.execution, "session.jsonl"), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  expect(records[0]).toEqual(JSON.parse(stdout));
  expect(records[1]).toMatchObject({
    schemaVersion: 1,
    exitCode: 0,
    usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
  });
  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(trajectory.extra.native_events).toEqual(records);
  expect(trajectory.steps.at(-1)).toMatchObject({ source: "agent", message: "答案是 2" });
  expect(trajectory.final_metrics).toMatchObject({ total_prompt_tokens: 12, total_completion_tokens: 5 });
  expect(trajectory.extra.complete).toBe(true);
  expect(process.stopped()).toBe(0);
});

test("preserves native tool diagnostics in order and coalesces streaming text", async () => {
  const value = await context("tools");
  const stdout = envelope(true, [
    ...[..."Checking source."].map(delta => event("chat.delta", { delta })),
    event("chat.final", { content: "Checking source." }),
    event("chat.tool_call", { tool_call: { name: "read_file", arguments: '{"file_path":"/workspace/input/demo.txt"}', tool_call_id: "c1" } }),
    event("chat.tool_result", { tool_name: "read_file", tool_call_id: "c1", result: "compatibility display", rendered_result: "field missing", success: false, status: "error", is_error: true }),
    event("tool.use", { name: "bash", arguments: { command: "ls /workspace/output" }, id: "c2" }),
    event("tool.result", { tool_name: "bash", tool_call_id: "c2", result: { files: ["demo.xlsx"] }, success: true }),
    event("chat.delta", { content: "Saved " }),
    event("chat.final", { content: "Saved demo.xlsx" }),
  ]);

  await consumeJiuwenswarm(processHandle({ stdout }).handle, value, "");

  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(trajectory.steps.filter(step => step.tool_calls)).toMatchObject([
    { tool_calls: [{ function_name: "read_file", tool_call_id: "c1", arguments: { file_path: "/workspace/input/demo.txt" } }],
      observation: { results: [{ source_call_id: "c1", content: "field missing", extra: { status: "error" } }] } },
    { tool_calls: [{ function_name: "bash", tool_call_id: "c2", arguments: { command: "ls /workspace/output" } }],
      observation: { results: [{ source_call_id: "c2", content: JSON.stringify({ files: ["demo.xlsx"] }) }] } },
  ]);
  expect(trajectory.steps.some(step => step.message === "Checking source.")).toBe(true);
  expect(trajectory.extra.complete).toBe(true);
});

test("maps original event times to ATIF steps and pairs tool starts and results by ID", async () => {
  const value = await context("timestamps");
  const at = Date.parse("2026-12-09T09:35:00.000Z");
  const stdout = envelope(true, [
    event("chat.reasoning", { content: "Checking", timestamp: at + 1_000 }),
    event("chat.reasoning", { content: " inputs", timestamp: at + 1_500 }),
    event("chat.tool_call", { name: "read_file", tool_call_id: "first", timestamp: at + 2_000 }),
    event("tool.use", { name: "list_files", id: "second", timestamp: (at + 3_000) / 1_000 }),
    event("tool.result", { id: "second", result: "Found files", timestamp: at + 4_000 }),
    event("chat.tool_result", { tool_call_id: "first", result: "Read input", timestamp: "2026-12-09T09:35:05.000Z" }),
    event("chat.delta", { delta: "Done", timestamp: at + 6_000 }),
    event("chat.final", { content: "Done", timestamp: at + 7_000 }),
  ]);

  await consumeJiuwenswarm(processHandle({ stdout }).handle, value, "");

  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(trajectory.steps.filter(step => step.source === "agent")).toMatchObject([
    {
      timestamp: "2026-12-09T09:35:01.000Z",
      reasoning_content: "Checking inputs",
      tool_calls: [{ tool_call_id: "first" }, { tool_call_id: "second" }],
      observation: { results: [
        { source_call_id: "second", extra: { started_at: "2026-12-09T09:35:03.000Z", ended_at: "2026-12-09T09:35:04.000Z", timing_source: "runtime" } },
        { source_call_id: "first", extra: { started_at: "2026-12-09T09:35:02.000Z", ended_at: "2026-12-09T09:35:05.000Z", timing_source: "runtime" } },
      ] },
    },
    { timestamp: "2026-12-09T09:35:06.000Z", message: "Done" },
  ]);
  expect(trajectory.extra.ended_at).toBe("2026-12-09T09:35:07.000Z");
  expect(trajectory.extra.native_events?.[0]).toEqual(JSON.parse(stdout));
});

test.each(["start", "result", "neither"])("does not mark a tool interval as measured with native time on %s", async nativeTime => {
  const value = await context("partial-times");
  const at = Date.parse("2026-12-09T09:35:00.000Z");
  const stdout = envelope(true, [
    event("chat.tool_call", { name: "read_file", tool_call_id: "c1", ...(nativeTime === "start" && { timestamp: at }) }),
    event("chat.tool_result", { tool_call_id: "c1", result: "Read input", ...(nativeTime === "result" && { timestamp: at + 1_000 }) }),
    event("chat.final", { content: "Done" }),
  ]);
  await consumeJiuwenswarm(processHandle({ stdout }).handle, value, "");
  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  const observation = trajectory.steps.find(step => step.observation)?.observation?.results[0];
  expect(observation?.extra).toEqual(expect.objectContaining({ started_at: expect.any(String), ended_at: expect.any(String) }));
  expect(observation?.extra).not.toHaveProperty("timing_source");
});

test("records redacted thinking in order with tool calls and assistant text", async () => {
  const value = await context("thinking");
  const stdout = envelope(true, [
    event("chat.delta", { content: "I will check. " }),
    event("chat.reasoning", { content: "Use " }),
    event("context.usage", {}),
    event("chat.reasoning", { content: "secret-" }),
    event("chat.reasoning", { content: "key" }),
    event("chat.tool_call", { name: "bash", tool_call_id: "c1", arguments: { command: "pwd" } }),
    event("chat.tool_result", { tool_name: "bash", tool_call_id: "c1", result: "/workspace", success: true }),
    event("chat.reasoning", { content: "The tool succeeded." }),
    event("chat.delta", { content: "Done" }),
    event("chat.final", { content: "Done" }),
  ]);
  const result = await consumeJiuwenswarm(processHandle({ stdout }).handle, value, "secret-key");
  expect(result.finalText).toBe("I will check. Done");
  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(trajectory.steps.flatMap(step => step.reasoning_content ?? []))
    .toEqual(["Use [redacted]", "The tool succeeded."]);
  expect(trajectory.extra.complete).toBe(true);
});

test("redacts nested tool arguments, results and identifiers before writing diagnostics", async () => {
  const value = await context("redact-tools");
  const secret = 'credential/with+"quote';
  const encoded = encodeURIComponent(secret);
  const stdout = envelope(true, [
    event("chat.tool_call", { tool_call: { name: `tool-${secret}`, tool_call_id: encoded, arguments: JSON.stringify({ [secret]: [{ value: secret }, { url: encoded }] }) } }),
    event("chat.tool_result", { tool_name: secret, tool_call_id: encoded, raw_output: { items: [secret, encoded] }, success: true }),
    event("chat.final", { content: "Done" }),
  ]);

  await consumeJiuwenswarm(processHandle({ stdout }).handle, value, secret);

  const text = await readFile(join(value.paths.execution, "trajectory.json"), "utf8");
  expect(text).not.toContain(encoded);
  const doc = JSON.parse(text) as AtifTrajectory;
  expect(doc.steps[1]).toMatchObject({ tool_calls: [{ function_name: "tool-[redacted]", tool_call_id: "[redacted]",
    arguments: { "[redacted]": [{ value: "[redacted]" }, { url: "[redacted]" }] } }],
    observation: { results: [{ source_call_id: "[redacted]", content: JSON.stringify({ items: ["[redacted]", "[redacted]"] }) }] } });
});

test("reports a runtime error envelope even when the process exits 0", async () => {
  const value = await context("runtime-error");
  const stdout = envelope(false, [
    event("runtime.error", { error: "No valid model entries found in config", execution_id: "e" }, false),
  ]);
  const process = processHandle({ stdout });

  await expect(consumeJiuwenswarm(process.handle, value, "")).rejects.toMatchObject({
    code: "INTERNAL_ERROR",
  });
});

test("maps only the process CLI's explicit deadline to a solve phase timeout and preserves diagnostics", async () => {
  const value = await context("phase-timeout");
  const stdout = envelope(false, [
    event("chat.delta", { content: "Partial work" }),
    event("runtime.error", { error: "process CLI execution timed out" }, false),
  ]);
  const process = processHandle({ stdout, stderr: "runtime cancelled", code: 124 });

  await expect(consumeJiuwenswarm(process.handle, value, "")).rejects.toMatchObject({
    name: "PhaseTimeoutError", code: "SOLVER_AGENT_TIMEOUT", phase: "execute",
    message: "jiuwenswarm reported an error: process CLI execution timed out",
    cause: { code: "INTERNAL_ERROR" },
  });
  const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(trajectory.steps.map(step => step.source)).toEqual(["system", "agent", "system"]);
  expect(trajectory.steps.at(-1)?.extra?.details).toMatchObject({ code: "SOLVER_AGENT_TIMEOUT" });
  expect(await readFile(join(value.paths.execution, "stderr.log"), "utf8")).toBe("runtime cancelled");
  expect(process.stopped()).toBe(1);
});

test.each(["recovery-exhausted", "iteration-budget-exhausted"])(
  "returns actual output for the native empty-length guard's typed %s event", async reason => {
    const value = await context("output-truncated");
    const message = `EMPTY_TRUNCATED_MODEL_RESPONSE: ${reason}; recovery limit=1`;
    const stdout = envelope(false, [event("chat.delta", { content: "partial" }),
      event("chat.error", { error_type: "EmptyLengthResponseError", error: message })]);
    const process = processHandle({ stdout, stderr: "local guard fixture" });
    const warnings: unknown[] = [];
    const result = await consumeJiuwenswarm(process.handle, { ...value, warning: warning => warnings.push(warning) }, "");
    expect(result.finalText).toBe("partial");
    expect(warnings).toEqual([expect.objectContaining({ code: "SOLVER_OUTPUT_LIMIT", message: expect.stringContaining(message) })]);
    const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
    expect(trajectory.steps.some(step => step.extra?.type === "error")).toBe(false);
    expect(trajectory.extra).toMatchObject({ status: "completed", final_text: "partial" });
    expect(await readFile(join(value.paths.execution, "stderr.log"), "utf8")).toBe("local guard fixture");
  },
);

test.each(["runtime-error", "crash", "signal", "cancelled"])("does not hide %s after a typed truncation", async scenario => {
  const value = await context("truncated-failure");
  const stdout = envelope(false, [event("chat.error", { error_type: "EmptyLengthResponseError",
    error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }),
  ...(scenario === "runtime-error" ? [event("runtime.error", { error: "AuthenticationError: invalid api key" }, false)] : [])]);
  const signal = scenario === "cancelled" ? AbortSignal.abort(new DOMException("cancelled", "AbortError")) : value.signal;
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: scenario === "crash" ? 137 : 0,
    signal: scenario === "signal" ? "SIGTERM" : null }).handle, { ...value, signal }, ""))
    .rejects.toMatchObject(scenario === "cancelled" ? { name: "AbortError" }
      : { code: scenario === "runtime-error" ? "INTERNAL_ERROR" : "SOLVER_PROCESS_CRASHED" });
});

test.each([
  event("chat.error", { error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }),
  event("chat.error", { error_type: "OtherError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }),
  event("runtime.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }),
  event("chat.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-context-unavailable; recovery limit=1" }),
  event("chat.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-context-update-failed; recovery limit=1" }),
  event("chat.error", { error_type: "EmptyLengthResponseError", error: "quoted EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }),
  event("chat.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=2" }),
  event("chat.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1 HTTP 400" }),
  { ...event("chat.error", { error_type: "EmptyLengthResponseError", error: "EMPTY_TRUNCATED_MODEL_RESPONSE: recovery-exhausted; recovery limit=1" }), channel_id: "other" },
])("does not turn untyped markers, context failures or other events into output truncation", async failure => {
  const value = await context("not-output-truncated");
  await expect(consumeJiuwenswarm(processHandle({ stdout: envelope(false, [failure]) }).handle, value, ""))
    .rejects.toMatchObject({ code: "INTERNAL_ERROR" });
});

test.each([
  event("chat.error", { error: "process CLI execution timed out" }, false),
  event("runtime.error", { error: "upstream model timeout" }, false),
  event("runtime.error", { error: "AuthenticationError: request timed out" }, false),
  { ...event("runtime.error", { error: "process CLI execution timed out" }, false), channel_id: "other" },
])("does not normalize unrelated or permanent errors to a phase timeout", async failure => {
  const value = await context("unrelated-timeout");
  await expect(consumeJiuwenswarm(processHandle({ stdout: envelope(false, [failure]) }).handle, value, ""))
    .rejects.toMatchObject({ code: "INTERNAL_ERROR" });
});

test("a later deadline does not overwrite the original runtime failure", async () => {
  const value = await context("first-error");
  const stdout = envelope(false, [
    event("chat.error", { error: "AuthenticationError: invalid api key" }, false),
    event("runtime.error", { error: "process CLI execution timed out" }, false),
  ]);
  await expect(consumeJiuwenswarm(processHandle({ stdout }).handle, value, ""))
    .rejects.toMatchObject({ code: "INTERNAL_ERROR", message: expect.stringContaining("AuthenticationError") });
});

test("gates on a nonzero exit code", async () => {
  const value = await context("exited");
  const stdout = envelope(true, [event("chat.final", { answer: "partial" })]);
  const process = processHandle({ stdout, code: 3 });

  await expect(consumeJiuwenswarm(process.handle, value, "")).rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
});

test("keeps usage unknown without a usage summary and redacts the credential", async () => {
  const value = await context("redact");
  const secret = "jiuwenswarm/secret+canary";
  const stdout = envelope(true, [event("chat.final", { answer: `final ${secret}` })]);
  const process = processHandle({ stdout, stderr: `stderr ${secret}` });

  const result = await consumeJiuwenswarm(process.handle, value, secret);

  expect(result).toEqual({ finalText: "final [redacted]", usage: { inputTokens: null, outputTokens: null, totalTokens: null } });
  expect(await readFile(join(value.paths.execution, "stderr.log"), "utf8")).not.toContain(secret);
});

test("stops the process and keeps the error when cancelled", async () => {
  const controller = new AbortController();
  const value = await context("cancel", controller.signal);
  const release = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  let stopped = 0;
  const stdout = (async function* () {
    yield Buffer.from("partial", "utf8");
    await release.promise;
  })();
  const handle: ProcessHandle = {
    stdout,
    stderr: bytes("partial stderr"),
    done: exited.promise,
    async stop() {
      stopped++;
      release.resolve();
      exited.resolve({ code: null, signal: "SIGTERM" });
    },
  };

  const consuming = consumeJiuwenswarm(handle, value, "");
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(new DOMException("cancelled", "AbortError"));

  await expect(consuming).rejects.toMatchObject({ name: "AbortError" });
  expect(stopped).toBe(1);
});

test("parses a terminal envelope from multi-record output", () => {
  const text = `[diag] bootstrap\n${envelope(true, [event("chat.final", { answer: "ok" })])}`;
  expect(parseJiuwenswarmEnvelope(text).ok).toBe(true);
  expect(parseJiuwenswarmEnvelope(text).events).toHaveLength(1);
});

function machineFrames() {
  const base = { schema_version: "0.1", request_id: "request", session_id: "session" };
  return [
    { ...base, sequence: 0, type: "event", event_type: "chat.delta", payload: { delta: "partial", execution_id: "main" } },
    { ...base, sequence: 1, type: "event", event_type: "chat.usage_metadata", payload: {
      execution_id: "main", metadata: { usage_metadata: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } },
    } },
    { ...base, sequence: 2, type: "result", status: "completed", exit_code: 0, output: "answer",
      usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } },
  ];
}

function lines(records: unknown[]) {
  return records.map(frame => JSON.stringify(frame)).join("\n") + "\n";
}

test("uses the machine answer, attributes only step metadata and counts child and background calls once", async () => {
  const value = await context("jsonl");
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify({
    requests: 3, reported: 3, usage: { inputTokens: 40, outputTokens: 9, totalTokens: 49 },
  }) + "\n";
  const { handle } = processHandle({ stdout: lines(machineFrames()), stderr });
  await expect(consumeJiuwenswarm(handle, value, "")).resolves.toMatchObject({
    finalText: "answer", usage: { inputTokens: 40, outputTokens: 9, totalTokens: 49 },
    observations: { tokenAccounting: { complete: true, requests: 3, reported: 3 } },
  });
  const atif = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(atif.steps.filter(step => step.metrics).map(step => step.metrics)).toMatchObject([
    { prompt_tokens: 12, completion_tokens: 5 },
  ]);
  expect(atif.final_metrics).toMatchObject({ total_prompt_tokens: 40, total_completion_tokens: 9 });
});

test("does not certify main-only native usage as complete without a relay snapshot", async () => {
  const value = await context("native");
  const { handle } = processHandle({ stdout: lines(machineFrames()) });
  await expect(consumeJiuwenswarm(handle, value, "")).resolves.toMatchObject({
    usage: { totalTokens: 17 }, observations: { tokenAccounting: { source: "native", complete: false } },
  });
});

test("rejects partial, mixed or duplicated JSONL streams", () => {
  const [first, second, result] = machineFrames();
  for (const frames of [
    [first, second], [first, result], [first, second, result, result],
    [first, { ...second, request_id: "other" }, result], [first, second, { ...result, schema_version: "2" }],
    [first, second, { ...result, session_id: "other" }],
  ]) expect(() => parseJiuwenswarmEnvelope(lines(frames))).toThrow();
});

test("classifies machine deadline results even on a nonzero process exit", async () => {
  const value = await context("deadline");
  const stdout = lines([{ ...machineFrames()[2], sequence: 0, status: "timed_out", exit_code: 124,
    error: { code: "TIMEOUT", message: "Command timed out." } }]);
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 124 }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_AGENT_TIMEOUT" });
});
