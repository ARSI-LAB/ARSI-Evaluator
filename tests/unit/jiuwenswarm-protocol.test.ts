import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AttemptContext, ProcessHandle } from "../../src/index.js";
import type { AtifTrajectory } from "../../src/core/artifacts/atif.js";
import { readAtif, recoveredUsage } from "../../src/core/artifacts/read-atif.js";
import { collectAttemptAccounting } from "../../src/domains/harness/execution/attempt-accounting.js";
import { consumeJiuwenswarm } from "../../src/runtimes/jiuwenswarm/protocol.js";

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

test("consumes the terminal envelope after startup diagnostics", async () => {
  const value = await context("diagnostics");
  const terminal = envelope(true, [event("chat.final", { answer: "ok" })]);
  const { handle } = processHandle({ stdout: "[diag] bootstrap\n" + terminal });
  await expect(consumeJiuwenswarm(handle, value, "")).resolves.toMatchObject({ finalText: "ok" });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(JSON.parse(session.split("\n")[0] ?? "")).toEqual(JSON.parse(terminal));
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

test("keeps known relay usage once and exposes missing provider coverage on a successful solve", async () => {
  const value = await context("missing-report");
  const usage = { inputTokens: 36124423, outputTokens: 847426, totalTokens: 36971849,
    cacheReadTokens: 34230784, reasoningTokens: 624378 };
  const ledger = { requests: 335, reported: 334, usage };
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify(ledger) + "\n";
  await writeFile(join(value.paths.execution, "model-usage.json"), JSON.stringify(ledger));
  const solve = await consumeJiuwenswarm(processHandle({ stdout: lines(machineFrames()), stderr }).handle, value, "");
  const coverage = { requests: 335, reported: 334, complete: false, source: "model-relay" };
  expect(solve.usage).toEqual(usage);
  expect(solve.observations).toEqual({ tokenAccounting: coverage });
  const doc = await readAtif(value.paths.root, value.key, "agent/trajectory.json");
  expect(doc?.extra.complete).toBe(true);
  expect(doc?.extra.native_events?.at(-1)).toMatchObject({ usage, tokenAccounting: coverage });
  expect(doc?.final_metrics.extra).toMatchObject({ total_tokens: usage.totalTokens });
  expect(doc?.steps.filter(step => step.metrics).map(step => step.metrics)).toEqual([{ prompt_tokens: 12, completion_tokens: 5 }]);
  expect(await collectAttemptAccounting(value.paths.root, { key: value.key, solve }))
    .toMatchObject({ usage, complete: false, cost: null });
});

test("uses a later native result with exact input and output when the gateway missed a response", async () => {
  const value = await context("native-fallback");
  const [first, , result] = machineFrames();
  const stdout = lines([{ ...first, event_type: "chat.usage_summary", payload: {
    usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
  } }, { ...result, sequence: 1, usage: { input_tokens: 22, output_tokens: 8 } }]);
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify({
    requests: 2, reported: 1, usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 9 },
  });
  const solve = await consumeJiuwenswarm(processHandle({ stdout, stderr }).handle, value, "");
  expect(solve.usage).toEqual({ inputTokens: 22, outputTokens: 8, totalTokens: 30 });
  expect(solve.observations).toMatchObject({ tokenAccounting: { source: "native", complete: false } });
});

test("uses a checkpoint after a lost final control record without certifying coverage", async () => {
  const value = await context("control-missing");
  const usage = { inputTokens: 31, outputTokens: 8, totalTokens: 39, cacheReadTokens: 0, reasoningTokens: 3 };
  await writeFile(join(value.paths.execution, "model-usage.json"), JSON.stringify({ requests: 2, reported: 2, usage }));
  const solve = await consumeJiuwenswarm(processHandle({ stdout: lines(machineFrames()) }).handle, value, "");
  expect(solve.usage).toEqual(usage);
  expect(solve.observations).toMatchObject({ tokenAccounting: { requests: 2, reported: 2, complete: false } });
});

test("a stale checkpoint cannot replace or enrich a different control ledger", async () => {
  const value = await context("stale-checkpoint");
  const usage = { inputTokens: 31, outputTokens: 8, totalTokens: 39, reasoningTokens: 3 };
  const control = { requests: 3, reported: 2, usage };
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify(control);
  await writeFile(join(value.paths.execution, "model-usage.json"), JSON.stringify({
    requests: 2, reported: 2, usage: { ...usage, cacheReadTokens: 10, reasoningTokens: 4 },
  }));
  const solve = await consumeJiuwenswarm(processHandle({ stdout: lines(machineFrames()), stderr }).handle, value, "");
  expect(solve.usage).toEqual(usage);
  expect(solve.observations).toMatchObject({ tokenAccounting: { requests: 3, reported: 2, complete: false } });
});

test.each(["cancel", "timeout", "failure"])("reconciles checkpoint counters once after %s", async scenario => {
  const controller = new AbortController();
  const value = await context("interruption", controller.signal);
  const [first, second, result] = machineFrames();
  const failure = scenario === "failure";
  const base = { inputTokens: 20, outputTokens: 9, totalTokens: 29 };
  const counts = { requests: 3, reported: failure ? 3 : 2 };
  const saved = { ...base, cacheReadTokens: 8, cacheWriteTokens: 0, reasoningTokens: 3 };
  const modelUsage = { main: base };
  const ledger = failure ? { ...counts, usage: { ...base, modelUsage } }
    : { requests: 2, reported: 1, usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 1 } };
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify(ledger);
  await writeFile(join(value.paths.execution, "model-usage.json"), JSON.stringify({ ...counts, usage: saved }));
  const { handle } = processHandle({ stderr, code: 1 });
  const reason = new DOMException("ended", scenario === "timeout" ? "TimeoutError" : "AbortError");
  handle.stdout = (async function* () {
    yield Buffer.from(lines([first, second, { ...result, status: "failed", exit_code: 1 }]));
    if (!failure) controller.abort(reason);
  })();
  const expected = failure ? { ...saved, modelUsage } : saved;
  const pending = consumeJiuwenswarm(handle, value, "");
  if (scenario === "cancel") await expect(pending).rejects.toBe(reason);
  else await expect(pending).rejects.toMatchObject({
    code: failure ? "INTERNAL_ERROR" : "SOLVER_AGENT_TIMEOUT",
    partial: { usage: expected, observations: { incomplete: true, tokenAccounting: { complete: false, ...counts } } },
  });
  const doc = await readAtif(value.paths.root, value.key, "agent/trajectory.json");
  expect(doc?.extra.complete).toBe(false);
  expect(recoveredUsage(doc?.final_metrics)).toEqual(expected);
  expect(doc?.extra.native_events?.at(-1)).toMatchObject({ usage: expected, tokenAccounting: { ...counts, complete: false } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(JSON.parse(session.trimEnd().split("\n").at(-1) ?? "{}").usage).toEqual(expected);
  expect(await collectAttemptAccounting(value.paths.root, { key: value.key, solve: null }))
    .toMatchObject({ usage: expected, complete: false, cost: null });
});

test("a broken pipe retains usage from the other pipe without replacing the failure", async () => {
  const value = await context("pipe-failure");
  const usage = { inputTokens: 18, outputTokens: 6, totalTokens: 24, cacheReadTokens: 0, reasoningTokens: 4 };
  const { handle } = processHandle({ stderr: "EVALUATOR_MODEL_USAGE " + JSON.stringify({ requests: 2, reported: 1, usage }) });
  const error = new Error("lost stdout");
  handle.stdout = (async function* () { throw error; })();
  await expect(consumeJiuwenswarm(handle, value, "")).rejects.toMatchObject({
    code: "SOLVER_PROTOCOL_INVALID", cause: { cause: error },
    partial: { usage, observations: { incomplete: true, tokenAccounting: { complete: false, requests: 2, reported: 1 } } },
  });
  const doc = await readAtif(value.paths.root, value.key, "agent/trajectory.json");
  expect(recoveredUsage(doc?.final_metrics)).toEqual(usage);
  expect(doc?.extra.status).toBe("failed");
});

test("rejects partial, mixed, duplicated or malformed JSONL streams", async () => {
  const [first, second, result] = machineFrames();
  for (const frames of [
    [first, second], [first, result], [first, second, result, result],
    [first, { ...second, request_id: "other" }, result], [first, second, { ...result, schema_version: "2" }],
    [first, second, { ...result, session_id: "other" }],
    [{ ...first, payload: [] }, { ...result, sequence: 1 }],
    [{ ...result, sequence: 0, output: 12 }],
  ]) {
    const value = await context("invalid-stream");
    const { handle } = processHandle({ stdout: lines(frames) });
    await expect(consumeJiuwenswarm(handle, value, "")).rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
  }
});

test.each([[31, 8], [12, 5]])("recovers checkpoint details on timeout (%i input, %i output)", async (inputTokens, outputTokens) => {
  const value = await context("checkpoint");
  const stdout = lines([{ ...machineFrames()[2], sequence: 0, status: "timed_out", exit_code: 124 }]);
  const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cacheReadTokens: 11 };
  await writeFile(join(value.paths.execution, "model-usage.json"), JSON.stringify({ requests: 3, reported: 2, usage }));
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 124 }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_AGENT_TIMEOUT", partial: { usage, observations: { incomplete: true,
      tokenAccounting: { complete: false, requests: 3, reported: 2 } } } });
  const atif = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(atif.final_metrics).toMatchObject({ total_prompt_tokens: inputTokens, total_completion_tokens: outputTokens,
    total_cached_tokens: 11, extra: { total_tokens: usage.totalTokens } });
});

test.each([true, false])("keeps deadline usage on exit 124 with relay=%s", async relay => {
  const value = await context("deadline");
  const [first, second, result] = machineFrames();
  const stdout = lines([first, second, { ...result, status: "timed_out", exit_code: 124,
    error: { code: "TIMEOUT", message: "Command timed out." } }]);
  const counts = { inputTokens: 12, outputTokens: 5, totalTokens: 17 };
  const usage = relay ? { ...counts, cacheReadTokens: 9, reasoningTokens: 3, modelUsage: { main: counts } } : counts;
  const stderr = relay ? "EVALUATOR_MODEL_USAGE " + JSON.stringify({ requests: 2, reported: 1, usage }) + "\n" : "";
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 124, stderr }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_AGENT_TIMEOUT", partial: { finalText: "", usage,
      observations: { incomplete: true, tokenAccounting: { complete: false, source: relay ? "model-relay" : "native" } } } });
  const atif = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(atif.extra).toMatchObject({ status: "failed", complete: false });
  expect(atif.final_metrics).toMatchObject({ total_prompt_tokens: 12, total_completion_tokens: 5, extra: { total_tokens: 17 } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(JSON.parse(session.trim().split("\n").at(-1)!)).toMatchObject({ exitCode: 124, usage });
});

test("accepts nullable machine fields and falls back to visible text only when present", async () => {
  const [first, , result] = machineFrames();
  const empty = { ...first, event_type: "runtime.event", payload: null };
  for (const [start, answer] of [[empty, ""], [first, "partial"]] as const) {
    const value = await context("nullable");
    const stdout = lines([start, { ...result, sequence: 1, output: null }]);
    await expect(consumeJiuwenswarm(processHandle({ stdout }).handle, value, "")).resolves
      .toMatchObject({ finalText: answer, usage: { totalTokens: 17 } });
  }
});

test("does not replay earlier tool preambles into the interrupted reasoning step", async () => {
  const value = await context("tool-deadline");
  const [first, second, result] = machineFrames();
  const frame = (sequence: number, event_type: string, payload: object) =>
    ({ ...first, sequence, event_type, payload: { execution_id: "main", ...payload } });
  const stdout = lines([first, second,
    frame(2, "chat.tool_call", { name: "shell", tool_call_id: "t" }),
    frame(3, "chat.tool_result", { tool_call_id: "t", result: "ok" }),
    frame(4, "chat.llm_call_start", {}), frame(5, "chat.reasoning", { delta: "thinking" }),
    { ...result, sequence: 6, status: "timed_out", exit_code: 124, output: "partial" }]);
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 124 }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_AGENT_TIMEOUT", partial: { finalText: "", usage: { totalTokens: 17 } } });
  const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  const agents = doc.steps.filter(step => step.source === "agent");
  expect(agents.map(step => step.message)).toEqual(["partial", ""]);
  expect(agents[0]).toMatchObject({ metrics: { prompt_tokens: 12, completion_tokens: 5 },
    observation: { results: [{ source_call_id: "t" }] } });
  expect(agents[1]?.reasoning_content).toBe("thinking");
  expect(agents[1]?.metrics).toBeUndefined();
});

test.each(["relay", "checkpoint", "native"])("preserves verified frames on an outer deadline with %s", async source => {
  const controller = new AbortController();
  const value = await context("outer", controller.signal);
  const [first, second] = machineFrames();
  const data = Buffer.from(lines([{ ...first, payload: { execution_id: "main", delta: "你好 secret" } }, second]) + '{"type":');
  const counts = { inputTokens: 20, outputTokens: 9, totalTokens: 29, cacheReadTokens: 8, reasoningTokens: 3 };
  const usage = source === "relay" ? { ...counts, modelUsage: { main: counts } } : counts;
  const ledger = JSON.stringify({ requests: 2, reported: 2, usage });
  if (source === "checkpoint") await writeFile(join(value.paths.execution, "model-usage.json"), ledger);
  const { handle } = processHandle({ stderr: source === "relay" ? "log\nEVALUATOR_MODEL_USAGE " + ledger + "\n" : "" });
  handle.stdout = (async function* () {
    for (const byte of data) yield Uint8Array.of(byte);
    controller.abort(new DOMException("solve deadline", "TimeoutError"));
    throw new Error("pipe closed");
  })();
  const expected = source === "native" ? { inputTokens: 12, outputTokens: 5, totalTokens: 17 } : usage;
  await expect(consumeJiuwenswarm(handle, value, "secret", { maxEnvelopeBytes: 4096, maxStderrBytes: 2 }))
    .rejects.toMatchObject({ code: "SOLVER_AGENT_TIMEOUT", partial: { finalText: "", usage: expected, observations: { incomplete: true } } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(session).not.toContain("secret");
  const records = session.trim().split("\n").map(line => JSON.parse(line));
  expect(records[0].events).toHaveLength(2);
  expect(records[1].usage).toEqual(expected);
  if (source !== "native") expect(records[1].tokenAccounting).toMatchObject({ requests: 2, reported: 2, complete: false });
  const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(doc.extra).toMatchObject({ status: "failed", complete: false });
  expect(doc.steps.at(-1)?.extra?.details).toMatchObject({ code: "SOLVER_AGENT_TIMEOUT" });
  expect(doc.steps.filter(step => step.source === "agent")).toMatchObject([
    { message: "你好 [redacted]", metrics: { prompt_tokens: 12, completion_tokens: 5 } },
  ]);
  expect(doc.final_metrics.extra?.total_tokens).toBe(expected.totalTokens);
});

test("a prefix without a terminal frame never succeeds or accepts records after a sequence gap", async () => {
  const value = await context("gap");
  const [first, second, result] = machineFrames();
  const stdout = lines([first, second, { ...first, sequence: 7 }, { ...result, output: "untrusted" }]);
  await expect(consumeJiuwenswarm(processHandle({ stdout }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_PROTOCOL_INVALID", partial: { usage: { totalTokens: 17 } } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(session).not.toContain("untrusted");
});

test("counts distinct native rounds once when the ledger and terminal summary are missing", async () => {
  const [first, second] = machineFrames();
  const stdout = lines([first, second,
    { ...first, sequence: 2, event_type: "chat.llm_call_start", payload: {} },
    { ...first, sequence: 3 }, { ...second, sequence: 4 },
    { ...first, sequence: 5, event_type: "chat.llm_call_start", payload: {} },
    { ...first, sequence: 6 }, { ...second, sequence: 7 }, { ...second, sequence: 8 },
  ]);
  const value = await context("native-prefix");
  await expect(consumeJiuwenswarm(processHandle({ stdout }).handle, value, "")).rejects
    .toMatchObject({ code: "SOLVER_PROTOCOL_INVALID", partial: {
      usage: { inputTokens: 24, outputTokens: 10, totalTokens: 34 },
      observations: { incomplete: true, tokenAccounting: { complete: false } },
    } });
  const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(doc.steps.filter(step => step.metrics)).toHaveLength(2);
  expect(doc.final_metrics.extra?.total_tokens).toBe(34);
});

test.each([{ signal: "SIGTERM" }, { code: 143 }, { code: 137 }])("reports a terminated empty stream as a crash: %o", async exit => {
  const value = await context("terminated");
  await expect(consumeJiuwenswarm(processHandle({ stdout: "", ...exit }).handle, value, ""))
    .rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
});

test("preserves a JSONL timeout result when the process subsequently exits with 143", async () => {
  const value = await context("terminated-after-timeout");
  const [delta, usage, result] = machineFrames();
  const stdout = lines([delta, usage, { ...result, status: "timed_out", exit_code: 124 }]);
  await expect(consumeJiuwenswarm(processHandle({ stdout, code: 143 }).handle, value, ""))
    .rejects.toMatchObject({ code: "SOLVER_AGENT_TIMEOUT", partial: { usage: { totalTokens: 17 } } });
});

test("keeps complete long JSONL sessions and late usage when the stream exceeds the envelope limit", async () => {
  const value = await context("long-jsonl");
  const [delta, metadata, result] = machineFrames();
  const status = { ...delta, event_type: "chat.status", payload: { note: "secret" + "调".repeat(20) } };
  const frames = [status, status, status, status, status, delta, metadata, result]
    .map((frame, sequence) => ({ ...frame, sequence }));
  const input = Buffer.from(lines(frames).trimEnd().replaceAll("\n", "\r\n"), "utf8");
  const { handle } = processHandle();
  const stdout = (async function* () {
    for (const byte of input) yield Uint8Array.of(byte);
  })();
  await expect(consumeJiuwenswarm({ ...handle, stdout }, value, "secret",
    { maxEnvelopeBytes: 384, maxStderrBytes: 16 })).resolves.toMatchObject({
    finalText: "answer", usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
  });
  const native = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(native).not.toContain("secret");
  const [raw] = native.split("\n");
  const first = JSON.parse(raw ?? "");
  expect(first.events).toHaveLength(frames.length - 1);
  expect(first.events[0].payload.note).toBe("[redacted]" + "调".repeat(20));
  expect(first.result).toEqual(frames.at(-1));
  const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(doc.extra.native_events?.[0]).toMatchObject({ events_file: "session.jsonl", event_count: frames.length - 1 });
  expect(doc.steps.filter(step => step.metrics).map(step => step.metrics))
    .toMatchObject([{ prompt_tokens: 12, completion_tokens: 5 }]);
  expect(doc.final_metrics.extra?.total_tokens).toBe(17);
});

test.each(["gap", "oversize", "missing", "invalid UTF-8", "broken pipe"])("rejects %s after a long validated prefix", async issue => {
  const value = await context("broken-long-jsonl");
  const [delta, , result] = machineFrames();
  const prefix = Array.from({ length: 6 }, (_, sequence) => ({ ...delta, sequence }));
  const suffix = issue === "gap" ? [{ ...result, sequence: 7, output: "untrusted" }]
    : issue === "oversize" ? [{ ...result, sequence: 6, output: "untrusted" + "调".repeat(180) }] : [];
  const { handle } = processHandle({ stdout: lines([...prefix, ...suffix]) });
  if (issue === "broken pipe" || issue === "invalid UTF-8") {
    handle.stdout = (async function* () {
      yield Buffer.from(lines(prefix));
      if (issue === "broken pipe") throw new Error("interrupted");
      const terminal = Buffer.from(lines([{ ...result, sequence: 6, output: "invalid" }]));
      terminal[terminal.indexOf("invalid")] = 0xff;
      yield terminal;
    })();
  }
  await expect(consumeJiuwenswarm(handle, value, "", { maxEnvelopeBytes: 384, maxStderrBytes: 16 }))
    .rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(session).not.toContain("untrusted");
  const [raw] = session.split("\n");
  const first = JSON.parse(raw ?? "");
  expect(first.ok).toBe(false);
  expect(first.events).toHaveLength(6);
});

test("finishes the verified prefix and preserves usage if the exit promise rejects", async () => {
  const value = await context("rejected-exit");
  const [delta, metadata] = machineFrames();
  const exited = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  const { handle } = processHandle();
  handle.done = exited.promise;
  handle.stdout = (async function* () {
    yield Buffer.from(lines([delta, metadata]));
    exited.reject(new Error("process interrupted"));
  })();
  await expect(consumeJiuwenswarm(handle, value, "", { maxEnvelopeBytes: 384, maxStderrBytes: 16 }))
    .rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED", partial: { usage: { totalTokens: 17 } } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(JSON.parse(session.split("\n")[0] ?? "")).toMatchObject({ ok: false, events: [{ sequence: 0 }, { sequence: 1 }] });
});

test("still enforces the byte limit on a legacy envelope", async () => {
  const value = await context("long-legacy");
  const stdout = JSON.stringify({ ok: true, events: [], note: "调".repeat(140) }, null, 2);
  const { handle } = processHandle({ stdout });
  await expect(consumeJiuwenswarm(handle, value, "", { maxEnvelopeBytes: 384, maxStderrBytes: 16 }))
    .rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
});

test("writes multiple native batches and keeps terminal usage authoritative", async () => {
  const value = await context("batches");
  const [delta, metadata, result] = machineFrames();
  const event = { ...delta, event_type: "chat.status", payload: { note: "secret" + "x".repeat(128 * 1024) } };
  const relay = { inputTokens: 40, outputTokens: 9, totalTokens: 49 };
  const { handle } = processHandle({ stderr: "EVALUATOR_MODEL_USAGE " +
    JSON.stringify({ requests: 3, reported: 3, usage: relay }) + "\n" });
  handle.stdout = (async function* () {
    for (let sequence = 0; sequence < 17; sequence++) yield Buffer.from(lines([{ ...event, sequence }]));
    const batch = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
    expect(batch.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(batch).not.toContain("secret");
    yield Buffer.from(lines([{ ...delta, sequence: 17 }, { ...metadata, sequence: 18 }, { ...result, sequence: 19 }]));
  })();
  await expect(consumeJiuwenswarm(handle, value, "secret", { maxEnvelopeBytes: 256 * 1024, maxStderrBytes: 16 }))
    .resolves.toMatchObject({ finalText: "answer", usage: relay });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  const records = session.trimEnd().split("\n").map(line => JSON.parse(line));
  expect(records).toHaveLength(2);
  expect(records[0].events.map((frame: { sequence: number }) => frame.sequence))
    .toEqual(Array.from({ length: 19 }, (_, index) => index));
  expect(records[0].ok).toBe(true);
  expect(records[1].usage).toEqual(relay);
  const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
  expect(doc.extra.native_events).toMatchObject([
    { ok: true, events_file: "session.jsonl", event_count: 19 }, { usage: relay },
  ]);
  expect(doc.extra.native_events?.[0]).not.toHaveProperty("events");
  expect(doc.final_metrics.extra?.total_tokens).toBe(49);
  expect(doc.steps.filter(step => step.metrics).map(step => step.metrics))
    .toMatchObject([{ prompt_tokens: 12, completion_tokens: 5 }]);
});

test("retains small inline records and accepts pretty-printed legacy envelopes", async () => {
  for (const stdout of [
    lines(machineFrames()),
    JSON.stringify({ ok: true, events: [event("chat.final", { answer: "answer" })] }, null, 2),
  ]) {
    const value = await context("inline");
    await expect(consumeJiuwenswarm(processHandle({ stdout }).handle, value, "")).resolves.toMatchObject({ finalText: "answer" });
    const records = (await readFile(join(value.paths.execution, "session.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(records[0].events.length).toBeGreaterThan(0);
    const doc = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
    expect(doc.extra.native_events).toEqual(records);
  }
});

test("recognizes the configuration diagnostic after a long machine session", async () => {
  const value = await context("late-config");
  const stdout = lines([...machineFrames(), { evaluatorConfigurationError: "missing tool secret" }]);
  const { handle } = processHandle({ stdout, code: 78 });
  await expect(consumeJiuwenswarm(handle, value, "secret", { maxEnvelopeBytes: 384, maxStderrBytes: 16 }))
    .rejects.toMatchObject({ code: "CONFIG_INVALID", message: "missing tool [redacted]", partial: { usage: { totalTokens: 17 } } });
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  expect(session).not.toContain("secret");
  expect(JSON.parse(session.split("\n")[0] ?? "")).toMatchObject({ ok: false });
});

test("counts frame bytes independently of split CRLF delimiters", async () => {
  const value = await context("crlf");
  const [delta, , result] = machineFrames();
  const first = JSON.stringify({ ...delta, payload: { delta: "答".repeat(100) } });
  const { handle } = processHandle();
  handle.stdout = (async function* () {
    yield Buffer.from(first + "\r");
    yield Buffer.from("\n" + lines([{ ...result, sequence: 1 }]));
  })();
  await expect(consumeJiuwenswarm(handle, value, "",
    { maxEnvelopeBytes: Buffer.byteLength(first), maxStderrBytes: 16 })).resolves.toMatchObject({ finalText: "answer" });
});
