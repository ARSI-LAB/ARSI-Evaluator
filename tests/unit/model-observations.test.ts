import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { deflateRawSync } from "node:zlib";
import { verifyFileManifest } from "../../src/core/artifacts/artifacts.js";
import { inlineObservationText, isModelRequest, OBSERVATION_BYTES, parseObservations, RequestBudget, RequestRecorder } from "../../src/core/artifacts/request-observations.js";
import { parseRunnerOutput } from "../../src/runtimes/pi/protocol.js";
import type { ModelRequest } from "../../src/core/contracts/observations.js";
import type { FileManifest } from "../../src/core/contracts/result.js";
import { diagnosticBytes } from "../../src/runtimes/shared/cli-jsonl.js";
import { startTiming } from "../../src/runtimes/shared/request-timing.mjs";

const disk = vi.hoisted(() => ({ delay: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async importOriginal => {
  const io = await importOriginal<typeof import("node:fs/promises")>();
  return { ...io, writeFile: async (...args: Parameters<typeof io.writeFile>) => {
    if (disk.delay) {
      await disk.delay();
      // An underlying write may complete even though cancellation was requested.
      return io.writeFile(args[0], args[1], { flag: "wx", mode: 0o600 });
    }
    return io.writeFile(...args);
  } };
});

const { startModelRelay } = await import(new URL("../../src/runtimes/shared/assets/model-relay.mjs", import.meta.url).href);
const key = { runId: "run", unitId: "unit", attemptId: "attempt" };
const inventory = (): FileManifest => ({ schemaVersion: 3, files: [], missing: [] });
const frame = (data: unknown) => "data: " + JSON.stringify(data) + "\r\n\r\n";

async function exercise(handler: RequestListener, api: string, captureUsage = true) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test port");
  const updates: ModelRequest[] = [];
  const relay = await startModelRelay({ api, captureUsage, baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    apiKey: "upstream-secret", token: "relay-token", observeModelRequest: (request: ModelRequest) => updates.push(request) });
  try {
    const path = api === "anthropic-messages" ? "/messages" : api === "openai-responses" ? "/responses" : "/chat/completions";
    const response = await fetch(relay.endpoint + path, { method: "POST", headers: { authorization: "Bearer relay-token" }, body: "{}" });
    const bytes = await response.text();
    await new Promise(resolve => setImmediate(resolve));
    expect(updates.every(isModelRequest)).toBe(true);
    expect(JSON.stringify(updates)).not.toMatch(/upstream-secret|private-data|relay-token/u);
    return { bytes, updates, final: updates.at(-1)! };
  } finally {
    relay.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("one bounded terminal record per invocation, sealed independently of live sink failures and late events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "observations-"));
  try {
    const files = inventory();
    let published = 0;
    const recorder = new RequestRecorder(key, () => { published++; throw Error("offline"); });
    const timing = startTiming("pi", recorder.observe);
    timing.chunk(false, false, false);
    for (let i = 0; i < 10000; i++) timing.chunk(false, true, false);
    timing.finish("completed", { inputTokens: 3, outputTokens: 10000 });
    timing.finish("error");
    expect(published).toBe(3);
    const other = startTiming("pi", recorder.observe);
    recorder.stop();
    other.chunk(false, true, false);
    expect(await recorder.seal(directory, files)).toBe(true);
    other.finish("completed");
    expect(await readdir(directory)).toEqual(["runtime-observations.jsonl"]);
    const data = await readFile(join(directory, "runtime-observations.jsonl"), "utf8");
    expect(data.length).toBeLessThan(1500);
    expect(files.files).toEqual([expect.objectContaining({ kind: "runtime-observations", required: false,
      format: "jsonl", size: Buffer.byteLength(data), sha256: createHash("sha256").update(data).digest("hex") })]);
    const { requests } = parseObservations(data, key);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ status: "completed", chunks: 10000, inputTokens: 3, outputTokens: 10000 });
    expect(requests[0]?.gaps?.reduce((sum, n) => sum + n, 0)).toBe(9999);
    expect(requests[1]?.status).toBe("interrupted");
    expect(requests[1]?.ttftMs).toBeUndefined();
    expect(() => parseObservations(data, { ...key, unitId: "other" })).toThrow(/identity/u);
    expect(() => parseObservations(data + JSON.stringify(requests[0]))).toThrow(/duplicate/u);
    const conflicting = new RequestRecorder(key);
    startTiming("pi", conflicting.observe).finish("error");
    expect(await conflicting.seal(directory, inventory())).toBe(false);
    expect(await readFile(join(directory, "runtime-observations.jsonl"), "utf8")).toBe(data);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("small summaries share the inventory, remain bounded and verify identity and integrity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inline-"));
  try {
    const files = inventory();
    const recorder = new RequestRecorder(key);
    for (let i = 0; i < 3; i++) startTiming("pi", recorder.observe).finish("completed");
    expect(await recorder.seal(directory, files, true)).toBe(true);
    expect(await readdir(directory)).toEqual([]);
    const entry = files.inlineObservations!;
    expect(parseObservations(inlineObservationText(entry), key).requests).toHaveLength(3);
    await verifyFileManifest(directory, files, key);
    await expect(verifyFileManifest(directory, files, { ...key, attemptId: "other" })).rejects.toThrow(/identity/u);
    expect(() => inlineObservationText({ ...entry, data: entry.data + " " })).toThrow();
    expect(() => inlineObservationText({ ...entry, sha256: "0".repeat(64) })).toThrow(/checksum/u);
    const large = deflateRawSync("x".repeat(4097));
    expect(() => inlineObservationText({ ...entry, data: large.toString("base64"), size: large.length,
      sha256: createHash("sha256").update(large).digest("hex") })).toThrow();
    const other = inventory();
    other.missing.push({ path: "missing", reason: "长".repeat(1300) });
    const fallback = new RequestRecorder(key);
    startTiming("pi", fallback.observe).finish("completed");
    expect(await fallback.seal(directory, other, true)).toBe(true);
    expect(other.inlineObservations).toBeUndefined();
    expect(await readdir(directory)).toEqual(["runtime-observations.jsonl"]);
    await expect(verifyFileManifest(directory, { ...other, inlineObservations: entry }, key)).rejects.toThrow(/Duplicate/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("relay counts meaningful output only, preserves UTF-8 and includes usage without double-counting cache", async () => {
  const first = ": ping\r\n\r\n" + frame({ choices: [{ delta: { role: "assistant", content: "" } }] });
  const thinking = frame({ choices: [{ delta: { reasoning_content: "private-data" } }] });
  const last = frame({ choices: [{ delta: { content: "字" } }] }) +
    frame({ choices: [{ delta: { tool_calls: [{ function: { arguments: "{}" } }] }, finish_reason: "length" }] }) +
    frame({ usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 4 } } }) + "data: [DONE]\n\n";
  const { updates, final, bytes } = await exercise((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(first);
    setTimeout(() => { response.write(thinking); setTimeout(() => response.end(last), 20); }, 20);
  }, "openai-completions");
  expect(bytes).toBe(first + thinking + last);
  expect(updates).toHaveLength(5);
  expect(updates[0]?.ttftMs).toBeUndefined();
  expect(updates[1]).toMatchObject({ status: "running", ttftMs: final.firstReasoningMs });
  expect(updates[1]?.firstTextMs).toBeUndefined();
  expect(final).toMatchObject({ stream: "events", status: "completed", chunks: 3, inputTokens: 10,
    cachedTokens: 3, outputTokens: 6, reasoningTokens: 4, truncated: true, httpStatus: 200 });
  expect(final.firstChunkMs!).toBeLessThan(final.ttftMs!);
  expect(final.ttftMs!).toBeLessThan(final.firstTextMs!);
  expect(final.firstToolMs!).toBeGreaterThanOrEqual(final.firstTextMs!);
  expect(final.maxGapAtMs).toBe(final.ttftMs);
});

test("prefix-only forwarding stops after the first effective tool delta, retains no full-stream statistics", async () => {
  const data = frame({ type: "response.created" }) + frame({ type: "response.function_call_arguments.delta", delta: "{" }) +
    frame({ type: "response.output_text.delta", delta: "private-data" });
  const { bytes, final } = await exercise((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(data);
  }, "openai-responses", false);
  expect(bytes).toBe(data);
  expect(final).toMatchObject({ status: "completed", stream: "prefix", ttftMs: final.firstToolMs });
  expect(final.ttftMs).toBeDefined();
  expect(final.firstTextMs).toBeUndefined();
  expect(final.chunks).toBeUndefined();
  expect(final.lastOutputMs).toBeUndefined();
});

test("observing a 401 never retries authentication or assigns TTFT to a non-streamed response", async () => {
  let sent = 0;
  const { updates, final } = await exercise((_request, response) => {
    response.writeHead(++sent === 1 ? 401 : 200, { "content-type": "application/json" });
    response.end('{"content":"private-data"}');
  }, "anthropic-messages");
  expect(sent).toBe(1);
  expect(updates).toHaveLength(2);
  expect(final).toMatchObject({ status: "error", httpStatus: 401, stream: "none" });
  expect(final.retryOf).toBeUndefined();
  expect(final.ttftMs).toBeUndefined();
});

test("unknown and oversized SSE prefixes are forwarded without fabricating TTFT", async () => {
  const data = "data: {bad json}\r\n\r\n" + ": " + "x".repeat(65536) + "\r\n\r\n" +
    frame({ type: "response.output_text.delta", delta: "private-data" });
  const { final, bytes, updates } = await exercise((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(data);
  }, "openai-responses", false);
  expect(bytes).toBe(data);
  expect(updates).toHaveLength(2);
  expect(final).toMatchObject({ status: "completed", stream: "prefix" });
  expect(final.ttftMs).toBeUndefined();
});

test("stream failure after Anthropic thinking preserves timing and partial cache accounting", async () => {
  const data = frame({ type: "message_start", message: { usage: {
    input_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 } } }) +
    frame({ type: "content_block_delta", delta: { thinking: "private-data" } }) +
    frame({ type: "message_delta", usage: { output_tokens: 7 } }) +
    frame({ type: "error", error: { message: "private-data" } });
  const { final, bytes } = await exercise((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(data);
  }, "anthropic-messages");
  expect(bytes).toBe(data);
  expect(final).toMatchObject({ inputTokens: 15, cachedTokens: 4, cacheWriteTokens: 3, outputTokens: 7,
    status: "error", ttftMs: final.firstReasoningMs, chunks: 1 });
  expect(final.ttftMs).toBeDefined();
  expect(final.firstTextMs).toBeUndefined();
  expect(final.gaps).toBeUndefined();
});

test("continuous output uses bounded progress updates and retains the full gap distribution", () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const updates: ModelRequest[] = [];
    const timing = startTiming("pi", state => updates.push(state));
    for (now = 1; now <= 12000; now++) timing.chunk(true, false, false);
    expect(updates.map(r => r.chunks)).toEqual([undefined, 1, 5001, 10001]);
    now = 158000;
    timing.chunk(true, false, false);
    expect(updates.at(-1)).toMatchObject({ ttftMs: 1, chunks: 12001, lastOutputMs: 158000, maxGapMs: 146000, maxGapAtMs: 12000 });
    timing.finish("cancelled");
    timing.chunk(false, true, false);
    expect(updates).toHaveLength(6);
    expect(updates.at(-1)).toMatchObject({ status: "cancelled", chunks: 12001 });
    expect(updates.every(isModelRequest)).toBe(true);
    expect(updates.at(-1)?.gaps?.reduce((n, v) => n + v, 0)).toBe(12000);
  } finally { clock.mockRestore(); }
});

test("the optional Pi channel validates snapshots and rejects secret fields and contradictory metrics", () => {
  const received: ModelRequest[] = [];
  const call = startTiming("pi", item => received.push(item));
  call.chunk(false, true, false);
  call.finish("cancelled");
  const request = received.at(-1)!;
  const output = { schemaVersion: 1, type: "observation", request };
  expect(parseRunnerOutput(output)).toEqual(output);
  expect(request.status).toBe("cancelled");
  for (const change of [{ headers: {} }, { stream: "none" }, { ttftMs: 10000 }, { gaps: Array(12).fill(1) },
    { firstChunkMs: -1 }, { httpStatus: 900 }, { retryOf: "private-data" }]) {
    expect(() => parseRunnerOutput({ ...output, request: { ...request, ...change } })).toThrow();
  }
});

test("concurrent attempts release their shared capacity on early exit as well as seal", async () => {
  const budget = new RequestBudget(1);
  const first = new RequestRecorder(key, undefined, budget);
  const second = new RequestRecorder({ ...key, attemptId: "second" }, undefined, budget);
  const directory = await mkdtemp(join(tmpdir(), "observations-shared-"));
  try {
    startTiming("pi", first.observe).finish("completed");
    startTiming("pi", second.observe).finish("completed");
    first.close();
    const kept = startTiming("pi", second.observe);
    kept.finish("completed");
    expect(await second.seal(directory, inventory())).toBe(true);
    second.close();
    expect(budget.acquire()).toBe(true);
    expect(budget.acquire()).toBe(false);
    const data = await readFile(join(directory, "runtime-observations.jsonl"), "utf8");
    expect(parseObservations(data)).toMatchObject({ dropped: 1, requests: [{ id: kept.id }] });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("slow staging never publishes a late file or blocks the next attempt while I/O remains pending", async () => {
  const directory = await mkdtemp(join(tmpdir(), "observations-slow-"));
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const budget = new RequestBudget();
  const record = () => {
    const recorder = new RequestRecorder(key, undefined, budget);
    startTiming("pi", recorder.observe).finish("completed");
    return recorder;
  };
  const files = inventory();
  disk.delay = async () => { entered.resolve(); await gate.promise; };
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const waiting = record().seal(directory, files);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await waiting).toBe(false);
    expect(budget.backlogged).toBe(true);
    expect(await record().seal(directory, files)).toBe(false);
    vi.useRealTimers();
    gate.resolve();
    await vi.waitFor(() => expect(budget.backlogged).toBe(false));
    expect(await readdir(directory)).toEqual([]);
    expect(files.files).toEqual([]);
    disk.delay = undefined;
    expect(await record().seal(directory, files)).toBe(true);
    expect(files.files).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    gate.resolve();
    disk.delay = undefined;
    await rm(directory, { recursive: true, force: true });
  }
});

test("a very large attempt keeps bounded terminal records and reports omitted data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "observations-cap-"));
  try {
    const recorder = new RequestRecorder(key);
    for (let i = 0; i < 5000; i++) {
      recorder.observe({ id: randomUUID(), revision: 5, source: "pi", stream: "events", startedAt: Date.now(),
        status: "completed", retryOf: randomUUID(), retryWaitMs: 2.123, firstReasoningMs: 11.111, ttftMs: 11.111,
        firstTextMs: 12.345, firstChunkMs: 1.11, durationMs: 14.567, lastOutputMs: 12.345, maxGapMs: 1.234,
        maxGapAtMs: 11.111, chunks: 2, gaps: [0, 1, ...Array<number>(10).fill(0)], inputTokens: 1000,
        cachedTokens: 153, cacheWriteTokens: 12, reasoningTokens: 10, outputTokens: 31, costUsd: 0.01 });
    }
    expect(await recorder.seal(directory, inventory(), true)).toBe(true);
    const data = await readFile(join(directory, "runtime-observations.jsonl"), "utf8");
    const result = parseObservations(data, key);
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(OBSERVATION_BYTES);
    expect(result.dropped).toBeGreaterThan(0);
    expect(result.requests.length + result.dropped).toBe(5000);
    expect(result.reduced).toBe(result.requests.filter(request => !request.gaps).length);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("structured channel strips only frames, keeps split text intact and rejects unknown fields", async () => {
  const value: ModelRequest = { id: randomUUID(), source: "relay", startedAt: 10, status: "running", revision: 1, stream: "unknown" };
  const encode = (request: unknown) => Buffer.from("\x1eARSI1" + JSON.stringify(request) + "\x1f");
  const raw = Buffer.from("警告\n");
  const mixed = Buffer.concat([raw.subarray(0, 1), encode(value), encode({ ...value, secret: "private-data" }), raw.subarray(1)]);
  async function* chunks() { for (const byte of mixed) yield Uint8Array.of(byte); }
  const observed: ModelRequest[] = [];
  const parts: Uint8Array[] = [];
  for await (const chunk of diagnosticBytes(chunks(), item => observed.push(item))) parts.push(chunk);
  expect(Buffer.concat(parts)).toEqual(raw);
  expect(observed).toEqual([value]);
});

test("Codex private frames report only bounded counts by source, never individual Skill use", async () => {
  const summary = { selected: 3, task: 1, builtin: 0, plugin: -1, workspace: "10", invalidExternal: 2, path: "/private" };
  async function* chunks() {
    const data = Buffer.from("before\x1eARSI1" + JSON.stringify({ codexSkills: summary }) + "\x1fafter");
    for (const byte of data) yield Uint8Array.of(byte);
  }
  const events: unknown[] = [];
  const parts: Uint8Array[] = [];
  for await (const chunk of diagnosticBytes(chunks(), undefined, event => events.push(event))) parts.push(chunk);
  expect(Buffer.concat(parts).toString()).toEqual("beforeafter");
  expect(events).toEqual([["builtin", "discovered", 0], ["user", "discovered", 3], ["task", "discovered", 1],
    ["unknown", "invalid", 2]].map(([scope, fact, count]) => ({ source: "codex", kind: "inventory", type: "skill", scope, fact, count })));
  const safe: Uint8Array[] = [];
  for await (const chunk of diagnosticBytes(chunks(), undefined, () => { throw Error("offline"); })) safe.push(chunk);
  expect(Buffer.concat(safe).toString()).toEqual("beforeafter");
});
