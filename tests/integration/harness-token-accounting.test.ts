import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pythonRelayFiles } from "../../src/runtimes/shared/task-resource-files.js";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, expect, test } from "vitest";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import type { ProcessHandle } from "../../src/core/contracts/environment.js";
import { readAtif } from "../../src/core/artifacts/read-atif.js";
import { tokenMeters } from "../../src/core/results/meters.js";
import { sumStepSolves } from "../../src/domains/harness/execution/step-evidence.js";
import { collectAttemptAccounting } from "../../src/domains/harness/execution/attempt-accounting.js";
import { consumeClaudeCode } from "../../src/runtimes/claudecode/protocol.js";
import { consumeCodeBuddy } from "../../src/runtimes/codebuddy/protocol.js";
import { consumeCodex } from "../../src/runtimes/codex/protocol.js";
import { consume as consumeCustom } from "../../src/runtimes/custom/protocol.js";
import { consumeDsh } from "../../src/runtimes/dsh/protocol.js";
import { consumeHermes } from "../../src/runtimes/hermes/protocol.js";
import { consumeJiuwenswarm } from "../../src/runtimes/jiuwenswarm/protocol.js";
import { parseRunnerOutput, projectRunnerInput } from "../../src/runtimes/pi/protocol.js";
import { startModelRelay } from "../../src/runtimes/shared/assets/model-relay.mjs";
import { consumeNativeCode } from "../../src/runtimes/shared/native-code-protocol.js";
import { nativeCodeInstallation } from "../../src/runtimes/shared/native-code-runtime.js";
import { pythonUsage, usageSnapshot, withModelUsage } from "../../src/runtimes/shared/model-usage.js";
import { consumeTrae } from "../../src/runtimes/trae/protocol.js";
import { consumeZCode } from "../../src/runtimes/zcode/protocol.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function attempt(): Promise<AttemptContext> {
  const root = await mkdtemp(join(tmpdir(), "token-accounting-"));
  roots.push(root);
  const execution = join(root, "agent");
  await mkdir(execution);
  return { key: { runId: "run", unitId: "unit", attemptId: "try" },
    paths: { root, execution, products: join(root, "products"), validation: join(root, "verifier") },
    signal: AbortSignal.timeout(10000) };
}

async function* bytes(value: string) { yield Buffer.from(value); }
function processOutput(events: unknown[], stderr = ""): ProcessHandle {
  return { stdout: bytes(events.map(event => JSON.stringify(event)).join("\n") + "\n"),
    stderr: bytes(stderr), done: Promise.resolve({ code: 0, signal: null }), async stop() {} };
}

const parent = { inputTokens: 400, outputTokens: 40, totalTokens: 440 };
const expected = { inputTokens: 600, outputTokens: 60, totalTokens: 660 };
const nativeUsage = { input_tokens: 400, output_tokens: 40 };
const success = { type: "result", subtype: "success", is_error: false, result: "ok", usage: nativeUsage };
const snapshot = { type: "evaluator.model_usage", requests: 3, reported: 3, usage: expected };

test.each(["codex", "trae", "claudecode", "codebuddy", "zcode", "opencode", "qwencode", "kimicode", "minimaxcode"])(
  "%s uses a single parent + child ledger even when the CLI also reports usage", async name => {
    const context = await attempt();
    const turns = processOutput([{ type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: "ok" } },
      { type: "turn.completed", usage: nativeUsage }, snapshot]);
    const claude = processOutput([success, snapshot]);
    const solve = await (async () => {
      switch (name) {
        case "codex": return consumeCodex(turns, context, "");
        case "trae": return consumeTrae(turns, context, "");
        case "claudecode": return consumeClaudeCode(claude, context, "");
        case "codebuddy": return consumeCodeBuddy(claude, context, []);
        case "zcode": return consumeZCode(processOutput([{ type: "turn.completed", payload: { resultType: "success" } },
          { type: "result", response: "ok", usage: parent }, snapshot]), context, []);
        default: return consumeNativeCode(name, processOutput([
          { type: "evaluator.result", finalText: "ok", usage: expected }, snapshot,
        ]), context, []);
      }
    })();
    expect(solve.usage).toEqual(expected);
    const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
    expect(doc?.steps.every(step => !step.metrics)).toBe(true);
    expect(doc?.final_metrics.extra?.total_tokens).toBe(660);
    const record = { key: context.key, solve };
    expect(await collectAttemptAccounting(context.paths.root, record)).toMatchObject({ usage: expected, complete: true });
  });

test("Claude Code aggregates models once from the last cumulative snapshot including cache", async () => {
  const modelUsage = { a: { inputTokens: 350, outputTokens: 40, cacheReadInputTokens: 40, cacheCreationInputTokens: 10 },
    b: { inputTokens: 200, outputTokens: 20 } };
  const solve = await consumeClaudeCode(processOutput([{ ...success, result_index: 0, modelUsage },
    { ...success, result_index: 1, modelUsage }]), await attempt(), "");
  expect(solve.usage).toEqual({ ...expected, modelUsage: {
    a: { ...parent, cacheReadTokens: 40, cacheWriteTokens: 10 },
    b: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
  } });
});

test.each(["DSH", "DEEPAGENTS"])("%s keeps request totals separate from the replay of the main graph", async label => {
  const context = await attempt();
  const solve = await consumeDsh(processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_start", turn: 1, step: 1 },
    { ...snapshot, reported: 2, usage: parent }, snapshot,
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: parent },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "final", text: "ok" },
  ]), context, "", undefined, label);
  expect(solve.usage).toEqual(expected);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.steps.findLast(step => step.source === "agent")?.metrics).toEqual({ prompt_tokens: 400, completion_tokens: 40 });
  expect(doc?.final_metrics.extra?.total_tokens).toBe(660);
});

test("DeepAgents counts SDK retries once across the relay, callback snapshots and graph replay", async () => {
  const context = await attempt();
  const callbacks = { ...snapshot, usage: { inputTokens: 800, outputTokens: 80, totalTokens: 880 } };
  const usage = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 };
  const ledger = { requests: 4, reported: 4, usage };
  const solve = await consumeDsh(processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    callbacks, callbacks,
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_start", turn: 1, step: 1 },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: parent },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "final", text: "ok" },
  ], `EVALUATOR_MODEL_USAGE ${JSON.stringify(ledger)}\n`), context, "", undefined, "DEEPAGENTS");
  expect(solve).toMatchObject({ usage, observations: { tokenAccounting: {
    source: "model-relay", requests: 4, reported: 4, complete: true,
  } } });
  expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve }))
    .toMatchObject({ usage, complete: true });
});

test.each(["hermes", "jiuwenswarm"])("%s captures split usage markers beyond the stderr limit", async name => {
  const context = await attempt();
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify(snapshot) + "\n";
  const path = join(context.paths.execution, "usage.json");
  await writeFile(path, JSON.stringify({ ...nativeUsage, total_tokens: 440 }));
  const handle = processOutput([{ ok: true, events: [
    { payload: { event_type: "chat.final", answer: "ok" }, ok: true },
    { payload: { event_type: "chat.usage_summary", usage: nativeUsage }, ok: true },
  ] }]);
  handle.stderr = (async function* () {
    yield Buffer.alloc(1024 * 1024 + 128, 120);
    yield Buffer.from("\n" + stderr.slice(0, 8));
    yield Buffer.from(stderr.slice(8) + "x".repeat(8192));
  })();
  const solve = name === "hermes" ? await consumeHermes(handle, context, "", path) : await consumeJiuwenswarm(handle, context, "");
  expect(solve.usage).toEqual(expected);
});

test.each(["pi", "simpleagent"])("%s runner transports complete and partial coverage", async () => {
  for (const reported of [3, 2]) {
    const result = withModelUsage({ finalText: "ok", usage: parent }, { ...snapshot, reported });
    const parsed = parseRunnerOutput({ schemaVersion: 1, type: "result", result });
    if (parsed.type !== "result") throw Error("Missing runner result");
    const context = await attempt();
    expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: parsed.result }))
      .toMatchObject({ usage: expected, complete: reported === 3 });
  }
});

test.each(["openai-responses", "openai-completions", "anthropic-messages"])(
  "%s counts each concurrent JSON or streaming response exactly once", async api => {
    const chat = api === "openai-completions";
    const messages = api === "anthropic-messages";
    const route = chat ? "/chat/completions" : messages ? "/messages" : "/responses";
    const options: unknown[] = [];
    const server = createServer(async (req, res) => {
      const body = JSON.parse(await text(req));
      const n = body.n;
      if (n === -1) {
        const initial = { usage: { input_tokens: 10, output_tokens: 0 } };
        const event = messages ? { type: "message_start", message: initial } : { type: "response.created", response: initial };
        res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + JSON.stringify(event) + "\n\n");
        return;
      }
      const usage = chat ? { prompt_tokens: 100 * n, completion_tokens: 10 * n, prompt_tokens_details: { cached_tokens: 25 } }
        : { input_tokens: 100 * n - (messages ? 30 : 0), output_tokens: 10 * n,
          ...(messages && { cache_read_input_tokens: 20, cache_creation_input_tokens: 10 }) };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage: n ? usage : undefined }));
        return;
      }
      options.push(body.stream_options);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const start = messages ? { type: "message_start", message: { usage: { ...usage, output_tokens: 0 } } } : { usage };
      const end = messages ? { type: "message_delta", usage: { output_tokens: 10 * n } } : { response: { usage } };
      if (chat) {
        const progress = { choices: [{ delta: { content: "hi" }, finish_reason: null }],
          usage: { prompt_tokens: 100 * n, completion_tokens: 1 } };
        res.write("data: " + JSON.stringify(progress) + "\n\n");
      }
      for (const event of [start, end, end]) res.write("data: " + JSON.stringify(event) + "\r\n\r\n");
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing loopback port");
    const relay = await startModelRelay({ api, baseUrl: "http://127.0.0.1:" + address.port + "/v1",
      apiKey: "fixture", token: "local", captureUsage: true });
    const send = async (n: number, path = route) => {
      const response = await fetch(relay.endpoint + path, { method: "POST",
        headers: { authorization: "Bearer local", "content-type": "application/json" },
        body: JSON.stringify({ n, stream: n > 1 || n === -1 }) });
      expect(response.status).toBe(200);
      await response.text();
    };
    try {
      await Promise.all([send(1), send(2), send(3)]);
      if (messages) await send(1, "/messages/count_tokens");
      if (chat) expect(options).toEqual([undefined, undefined]);
      const counters = { ...expected, ...(messages && { cacheReadTokens: 60, cacheWriteTokens: 30 }),
        ...(chat && { cacheReadTokens: 75 }) };
      expect(relay.snapshot()).toEqual({ requests: 3, reported: 3, usage: counters });
      await send(0);
      const result = withModelUsage({ finalText: "ok", usage: parent }, relay.snapshot());
      expect(result.observations).toMatchObject({ tokenAccounting: { complete: false, requests: 4, reported: 3 } });
      if (!chat) {
        await send(-1);
        expect(await relay.finish()).toEqual(messages
          ? { requests: 5, reported: 3, provisional: 1, usage: { inputTokens: 610, outputTokens: 60, totalTokens: 670 } }
          : { requests: 5, reported: 3, usage: counters });
      }
    } finally {
      relay.close();
      server.closeAllConnections();
      server.close();
    }
  });

test.each(["hermes", "jiuwenswarm"])("%s staged Python bridge meters parallel child calls", async name => {
  const { paths } = await attempt();
  const runner = join(paths.execution, "runner.py");
  const entry = name === "hermes" ? "runner.py" : "multimodal-runner.py";
  await copyFile("src/runtimes/" + name + "/assets/" + entry, runner);
  for (const file of pythonRelayFiles("agent")) await copyFile(file.source, join(paths.root, file.target));
  const server = createServer(async (req, res) => {
    const { n } = JSON.parse(await text(req));
    const valid = req.headers.authorization === "Bearer upstream" && req.url === "/v1/chat/completions";
    res.writeHead(valid ? 200 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify({ usage: { prompt_tokens: n * 100, completion_tokens: n * 10 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const { stderr } = await promisify(execFile)(process.platform === "win32" ? "python" : "python3",
      ["-I", "-B", "tests/fixtures/harness-model-usage.py", name, runner, "http://127.0.0.1:" + address.port + "/v1"],
      { timeout: 15000, env: { ...process.env, EVALUATOR_RELAY_NODE: process.execPath } });
    expect(stderr).not.toContain("upstream");
    expect(pythonUsage(stderr)).toEqual({ requests: 3, reported: 3, usage: expected });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 20000);

test("Pi extension creates a separate agent with no tool usage in the parent session", async () => {
  const context = await attempt();
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await text(req));
    const content = body.messages.at(-1).content;
    requests.push(typeof content === "string" ? content : content[0].text);
    const n = requests.length;
    const chunk = (choices: unknown[], usage?: object) => "data: " + JSON.stringify({
      id: "chatcmpl-" + n, object: "chat.completion.chunk", created: 1, model: "test", choices, usage,
    }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk([{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]));
    res.write(chunk([{ index: 0, delta: {}, finish_reason: "stop" }]));
    res.write(chunk([], { prompt_tokens: n * 100, completion_tokens: n * 10, total_tokens: n * 110 }));
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const input = projectRunnerInput({
      key: context.key, input: { id: "unit", prompt: "parent request" },
      auth: { value: "fixture", reference: null },
      model: { name: "test", endpoint: "http://127.0.0.1:" + address.port + "/v1", provider: null, api: "openai-completions" },
      extensions: [resolve("tests/fixtures/pi-child-usage.mjs")],
      workdir: context.paths.root, outputDir: context.paths.execution,
    });
    const child = promisify(execFile)(process.execPath, ["dist/runtimes/pi/runner.js"], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: context.paths.root, USERPROFILE: context.paths.root },
      timeout: 25000,
    });
    child.child.stdin?.end(JSON.stringify(input) + "\n");
    const { stdout } = await child;
    expect(requests).toEqual(["child request", "parent request"]);
    const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
    expect(doc?.steps.flatMap(s => s.metrics ? [s.metrics] : [])).toEqual([
      expect.objectContaining({ prompt_tokens: 200, completion_tokens: 20 }),
    ]);
    expect(doc?.final_metrics.extra?.total_tokens).toBe(330);
    const response = parseRunnerOutput(JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? ""));
    if (response.type !== "result") throw Error("Missing runner result");
    const counts = { inputTokens: 300, outputTokens: 30, totalTokens: 330 };
    expect(response.result.usage).toEqual({ ...counts, modelUsage: { test: counts } });
    expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: response.result }))
      .toMatchObject({ usage: { totalTokens: 330 }, complete: true });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 30000);

test("Custom JSON accepts one inclusive usage record and rejects inconsistent counters", async () => {
  const run = (usage?: unknown) => consumeCustom(processOutput([{ finalText: "ok", usage }]), "json", AbortSignal.timeout(1000));
  expect((await run()).usage.totalTokens).toBeNull();
  expect((await run(expected)).usage).toEqual(expected);
  expect((await run({ inputTokens: 0, outputTokens: 0 })).usage.totalTokens).toBe(0);
  expect((await run({ ...expected, modelUsage: { partial: parent } })).usage.modelUsage).toEqual({ partial: parent });
  for (const bad of [null, {}, { ...expected, modelUsage: { x: { ...parent, totalTokens: 999 } } },
    { ...expected, modelUsage: { x: parent, y: parent } }, { ...parent, totalTokens: 500 }, { ...parent, outputTokens: -1 },
    { inputTokens: 2.5, outputTokens: 1 }, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }]) {
    await expect(run(bad)).rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
  }
});

test("complete relay usage takes precedence even when a native snapshot is larger", () => {
  const result = withModelUsage({ finalText: "ok", usage: { ...expected, costUsd: 0.25 } },
    { requests: 1, reported: 1, usage: parent });
  expect(result.usage).toEqual(parent);
  expect(result.observations).toMatchObject({ tokenAccounting: { source: "model-relay", complete: true } });
});

test("an incomplete request ledger cannot inherit a complete native summary", async () => {
  const result = withModelUsage({ finalText: "ok", usage: expected, observations: {
    tokenAccounting: { source: "native", complete: true },
  } }, { requests: 2, reported: 1, usage: parent });
  expect(result.usage).toEqual(expected);
  expect(result.observations).toMatchObject({ tokenAccounting: { complete: false, requests: 2, reported: 1 } });
});

test.each(["finish", "timeout", "disconnect", "cancel"])("relay accounts for in-flight streams on %s", async mode => {
  const context = await attempt();
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    await text(req);
    ready.resolve();
    await resume.promise;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const n of [1, 40, 40]) {
      const event = { type: "response.completed", response: { usage: { input_tokens: 400, output_tokens: n } } };
      res.write("data: " + JSON.stringify(event) + "\n\n");
    }
    if (mode !== "disconnect") res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  const relay = await startModelRelay({ api: "openai-responses", baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "fixture", token: "local", captureUsage: true, outputDir: context.paths.execution });
  const recover = () => collectAttemptAccounting(context.paths.root, { key: context.key, solve: null });
  try {
    const client = new AbortController();
    const request = fetch(relay.endpoint + "/responses", { method: "POST", signal: client.signal,
      headers: { authorization: "Bearer local" }, body: "{}" }).then(response => response.text()).catch(() => null);
    await ready.promise;
    expect(relay.snapshot()).toEqual({ requests: 1, reported: 0, usage: {} });
    if (mode === "cancel") {
      relay.close();
      resume.resolve();
      await request;
      expect(relay.snapshot()).toEqual({ requests: 1, reported: 0, usage: {} });
      expect(await recover()).toMatchObject({ complete: false, usage: { totalTokens: null } });
    } else if (mode === "timeout") {
      expect(await relay.finish(15)).toEqual({ requests: 1, reported: 0, usage: {} });
      expect((await recover()).usage.totalTokens).toBeNull();
    } else {
      const finishing = mode === "finish" ? relay.finish() : undefined;
      resume.resolve();
      await expect.poll(() => relay.snapshot().usage.totalTokens).toBe(440);
      if (mode === "disconnect") client.abort();
      expect(await (finishing ?? relay.finish(15))).toEqual({ requests: 1, reported: 1, usage: parent });
      expect(await recover()).toMatchObject({ usage: parent, complete: false });
      await writeFile(join(context.paths.execution, "model-usage.json"), '{"requests":1,"reported":2,"usage":{}}');
      expect((await recover()).usage.totalTokens).toBeNull();
    }
    await request;
  } finally {
    resume.resolve();
    relay.close();
    server.closeAllConnections();
    server.close();
  }
});

test.each(["DSH", "DEEPAGENTS"])("%s keeps the most recent cumulative usage when the graph fails", async label => {
  const context = await attempt();
  const handle = processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    { ...snapshot, reported: 1, usage: parent }, snapshot,
    { type: "error", message: "graph interrupted" },
  ]);
  await expect(consumeDsh(handle, context, "", undefined, label)).rejects.toThrow();
  expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: null }))
    .toMatchObject({ complete: false, usage: expected });
});

test("a later interrupted step contributes its known calls once without making the solve complete", async () => {
  const context = await attempt();
  const solve = withModelUsage({ finalText: "one", usage: parent }, { requests: 1, reported: 1, usage: parent });
  const fields = { startedAt: "", finishedAt: "", evidencePath: "", errors: [], verdict: null };
  const accounting = tokenMeters({ usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
    cost: null, currency: null, complete: false });
  const combined = sumStepSolves([{ ...fields, name: "first", solve }, { ...fields, name: "next", solve: null, accounting }]);
  expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: combined }))
    .toMatchObject({ complete: false, usage: expected });
});

test.each([true, false])("failed Claude turns deduplicate messages (modelUsage=%s)", async hasModels => {
  const context = await attempt();
  const invoke = (text: string) => ({ type: "assistant", message: {
    id: "same-message", role: "assistant", content: [{ type: "text", text }], usage: nativeUsage,
  } });
  const modelUsage = { primary: parent, child: { inputTokens: 200, outputTokens: 20 } };
  const handle = processOutput([invoke("partial"), invoke("complete"),
    { type: "result", subtype: "error_max_turns", is_error: true, ...(hasModels && { modelUsage }) }]);
  await expect(consumeClaudeCode(handle, context, "")).rejects.toMatchObject({ code: "SOLVER_RESULT_INCOMPLETE" });
  expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: null }))
    .toMatchObject({ complete: false, usage: hasModels ? expected : parent });
});

test("a successful Custom step with missing usage leaves combined coverage partial", async () => {
  const context = await attempt();
  const steps = await Promise.all([parent, undefined].map(async (usage, index) => {
    const solve = await consumeCustom(processOutput([{ finalText: "ok", usage }]), "json", context.signal);
    const accounting = tokenMeters(await collectAttemptAccounting(context.paths.root, { key: context.key, solve }));
    return { name: String(index), solve, accounting, startedAt: "", finishedAt: "", verdict: null, evidencePath: "", errors: [] };
  }));
  const solve = sumStepSolves(steps);
  expect(solve?.observations).toMatchObject({ tokenAccounting: { complete: false } });
  expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve, steps }))
    .toMatchObject({ usage: parent, complete: false });
});

test.each([
  { status: 500, billable: true, requests: 2, reported: 2, total: 542 },
  { status: 504, billable: false, requests: 2, reported: 1, total: 440 },
  { status: 429, billable: false, requests: 1, reported: 1, total: 440 },
  { status: 400, billable: true, requests: 2, reported: 2, total: 542 },
  { status: 200, billable: true, requests: 2, reported: 1, total: 542 },
])("relay reconciles HTTP $status followed by retry (billable=$billable)", async scenario => {
  const context = await attempt();
  let calls = 0;
  const server = createServer(async (req, res) => {
    await text(req);
    if (++calls === 2) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage: nativeUsage }));
      return;
    }
    const usage = { prompt_tokens: 100, completion_tokens: 2 };
    if (scenario.status === 200) {
      const event = { choices: [{ delta: { content: "abc" }, finish_reason: null }], usage };
      res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + JSON.stringify(event) + "\n\n");
    } else {
      res.writeHead(scenario.status, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "failed" }, ...(scenario.billable && { usage }) }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  const relay = await startModelRelay({ api: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "fixture", token: "local", captureUsage: true, outputDir: context.paths.execution });
  try {
    for (const status of [scenario.status, 200]) {
      const response = await fetch(relay.endpoint + "/chat/completions", { method: "POST",
        headers: { authorization: "Bearer local" }, body: '{"stream":true}' });
      expect(response.status).toBe(status);
      await response.text();
      if (calls === 1 && status === 200) {
        expect(relay.snapshot()).toMatchObject({ reported: 0, provisional: 1 });
        expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve: null }))
          .toMatchObject({ usage: { totalTokens: 102 }, complete: false });
      }
    }
    const ledger = usageSnapshot(await relay.finish());
    expect(ledger).toMatchObject({ requests: scenario.requests, reported: scenario.reported });
    const solve = withModelUsage({ finalText: "ok", usage: parent }, ledger);
    expect(await collectAttemptAccounting(context.paths.root, { key: context.key, solve }))
      .toMatchObject({ usage: { totalTokens: scenario.total }, complete: scenario.requests === scenario.reported });
  } finally {
    relay.close();
    server.closeAllConnections();
    server.close();
  }
});

test.each([false, true])("Messages preserves 401 and accounts for an explicit client retry (usage=%s)", async billable => {
  const server = createServer(async (req, res) => {
    await text(req);
    if (req.headers["x-api-key"]) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
        error: { message: "use bearer", ...(billable && { usage: { input_tokens: 200, output_tokens: 20 } }) },
      }));
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ usage: nativeUsage }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  const relay = await startModelRelay({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: "fixture", token: "local", captureUsage: true });
  try {
    const rejected = await fetch(relay.endpoint + "/messages", { method: "POST",
      headers: { "x-api-key": "local" }, body: "{}" });
    expect(rejected.status).toBe(401);
    await rejected.text();
    const response = await fetch(relay.endpoint + "/messages", { method: "POST",
      headers: { authorization: "Bearer local" }, body: "{}" });
    await response.text();
    expect(response.status).toBe(200);
    const count = billable ? 2 : 1;
    expect(await relay.finish()).toEqual({ requests: count, reported: count, usage: billable ? expected : parent });
  } finally {
    relay.close();
    server.closeAllConnections();
    server.close();
  }
});

async function attributed(context: AttemptContext) {
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.final_metrics.extra?.total_tokens).toBe(660);
  return doc?.steps.flatMap(step => step.metrics ? [step.metrics] : []);
}

test.each(["claudecode", "codebuddy"])("%s meters a repeated message once using its own cache semantics", async name => {
  const context = await attempt();
  const message = (output: number) => ({ type: "assistant", message: {
    id: "response", content: "ok", usage: { input_tokens: 70, output_tokens: output,
      cache_read_input_tokens: 20, cache_creation_input_tokens: 10 },
  } });
  const handle = processOutput([message(1), message(5), success, snapshot]);
  if (name === "claudecode") await consumeClaudeCode(handle, context, "");
  else await consumeCodeBuddy(handle, context, []);
  expect(await attributed(context)).toEqual([{
    prompt_tokens: name === "claudecode" ? 100 : 70, completion_tokens: 5, cached_tokens: 20, cache_write_tokens: 10,
  }]);
  expect((await readAtif(context.paths.root, context.key, "agent/trajectory.json"))?.final_metrics.total_cached_tokens).toBe(20);
});

test("Claude Code waits for terminal usage by message ID and skips unmatched blocks and child-only calls", async () => {
  const context = await attempt();
  const block = (id: string) => ({ type: "assistant", message: {
    id, content: "ok", usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0 },
  } });
  const terminal = (id: string) => ({ type: "evaluator.message_usage", id,
    usage: { inputTokens: 100, outputTokens: 80, cacheReadTokens: 90 } });
  await consumeClaudeCode(processOutput([{ type: "evaluator.defer_message_usage" },
    block("response"), block("response"), block("unmatched"), success,
    terminal("child"), terminal("response"), snapshot,
  ]), context, "");
  expect(await attributed(context)).toEqual([{ prompt_tokens: 100, completion_tokens: 80, cached_tokens: 90 }]);
});

test("CodeBuddy does not invent cache writes from zero-filled OpenAI wrappers", async () => {
  const context = await attempt();
  const usage = { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 10 };
  const result = await consumeCodeBuddy(processOutput([
    { type: "assistant", message: { id: "response", content: "ok", usage } }, { ...success, usage },
  ]), context, []);
  expect(result.usage.cacheWriteTokens).toBeUndefined();
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.steps.flatMap(step => step.metrics ? [step.metrics] : [])).toEqual([
    { prompt_tokens: 100, completion_tokens: 5, cached_tokens: 10 },
  ]);
});

test.each(["codex", "trae"])("%s uses item counters only when attached to the message and keeps partial updates distinct from turn usage", async name => {
  const context = await attempt();
  const item = { type: "agent_message", id: "item-1", text: "ok" };
  const handle = processOutput([
    { type: "turn.started" },
    { type: "item.completed", item: { ...item, usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 1 } } },
    { type: "item.completed", item: { ...item, usage: { output_tokens: 10, reasoning_output_tokens: 3 } } },
    { type: "turn.completed", usage: nativeUsage }, snapshot,
  ]);
  if (name === "codex") await consumeCodex(handle, context, "");
  else await consumeTrae(handle, context, "");
  expect(await attributed(context)).toEqual([{ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 20, reasoning_tokens: 3 }]);
  expect((await readAtif(context.paths.root, context.key, "agent/trajectory.json"))?.final_metrics.total_cached_tokens).toBe(20);
});

test("DSH relay retains nested model details after the final event without adding native usage", async () => {
  const context = await attempt();
  const counts = { ...expected, reasoningTokens: 15, cacheReadTokens: 310 };
  const usage = { ...counts, modelUsage: { "test-model": counts } };
  const solve = await consumeDsh(processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_start", turn: 1, step: 1 },
    { type: "text", text: "ok" },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: parent },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "final", text: "ok" }, { ...snapshot, usage, source: "model-relay" },
  ]), context, "");
  expect(solve.usage).toEqual(usage);
  expect(solve.observations).toMatchObject({ tokenAccounting: { source: "model-relay", complete: true } });
  expect(await attributed(context)).toHaveLength(1);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.final_metrics.total_cached_tokens).toBe(310);
});

test.each(["DSH", "DEEPAGENTS"])("%s attaches a single model sample to parallel tool calls and leaves missing usage absent", async label => {
  const context = await attempt();
  const calls = ["one", "two"];
  const usage = { inputTokens: label === "DSH" ? 70 : 100, outputTokens: 10,
    cacheReadTokens: 20, cacheWriteTokens: 10, totalTokens: 110 };
  await consumeDsh(processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "status", phase: "step_start", turn: 1, step: 1 },
    ...calls.map(callId => ({ type: "tool_call", callId, tool: "read", input: {} })),
    ...calls.map(callId => ({ type: "tool_result", callId, status: "completed", result: "test" })),
    { type: "status", phase: "step_end", turn: 1, step: 1, usage },
    { type: "status", phase: "step_start", turn: 1, step: 2 },
    { type: "text", text: "ok" },
    { type: "status", phase: "step_end", turn: 1, step: 2 },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
    { type: "final", text: "ok" }, snapshot,
  ]), context, "", undefined, label);
  expect(await attributed(context)).toEqual([{ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 20, cache_write_tokens: 10 }]);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.steps.find(step => step.metrics)?.observation?.results).toHaveLength(2);
});

test("DeepAgents live messages retain their own usage once across graph replay", async () => {
  const context = await attempt();
  await consumeDsh(processOutput([
    { type: "session", sessionId: "parent", cwd: "/work" },
    { type: "trajectory_event", event: "message", at: new Date().toISOString(),
      data: { role: "assistant", id: "one", content: "ok", usage: { ...parent, cacheReadTokens: 50 } } },
    snapshot,
    { type: "status", phase: "turn_start", turn: 1, replayed: true },
    { type: "status", phase: "step_start", turn: 1, step: 1, replayed: true },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: parent, replayed: true },
    { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" }, replayed: true },
    { type: "final", text: "ok" },
  ]), context, "", undefined, "DEEPAGENTS");
  expect(await attributed(context)).toEqual([{ prompt_tokens: 400, completion_tokens: 40, cached_tokens: 50 }]);
});

test("Qwen ACP uses only isolated request boundaries, never a session summary or interleaved counters", async () => {
  const context = await attempt();
  const chunk = (text: string, meta = {}) => ({ type: "acp.message", message: { params: { sessionId: "s",
    update: { sessionUpdate: "agent_message_chunk", content: { text }, _meta: meta } } } });
  const event = (executionId: string, phase: string) => chunk("", { executionLifecycle: {
    sessionId: "s", kind: "request", executionId, phase, outcome: "success",
  } });
  const sample = chunk("", { usage: { ...parent, cachedReadTokens: 20, thoughtTokens: 5 } });
  await consumeNativeCode("qwencode", processOutput([
    event("a", "started"), chunk("first"), event("a", "ended"), sample, sample,
    event("b", "started"), event("c", "started"), chunk("mixed"),
    event("b", "ended"), sample, event("c", "ended"), sample,
    { type: "evaluator.result", finalText: "mixed", usage: expected }, snapshot,
  ]), context, []);
  expect(await attributed(context)).toEqual([{ prompt_tokens: 400, completion_tokens: 40, cached_tokens: 20 }]);
});

test("Hermes links tool-only usage by call ID after live tool completion", async () => {
  const context = await attempt();
  const file = join(context.paths.execution, "usage.json");
  await writeFile(file, JSON.stringify({ evaluator_messages: [
    { role: "assistant", content: "", tool_calls: [{ id: "one" }], usage: nativeUsage },
    { role: "tool", tool_call_id: "one", content: "done" },
  ] }));
  const handle = processOutput([], "EVALUATOR_MODEL_USAGE " + JSON.stringify(snapshot) + "\n");
  const frames = ["tool_call", "tool_result"].map(event => "\x1elive " + JSON.stringify({
    event, at: new Date().toISOString(), data: { callId: "one", tool: "read", result: "done" },
  }));
  handle.stdout = bytes([...frames, "ok"].join("\n"));
  await consumeHermes(handle, context, "", file, undefined, undefined, undefined, "live");
  expect(await attributed(context)).toEqual([{ prompt_tokens: 400, completion_tokens: 40 }]);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.steps.find(step => step.metrics)?.tool_calls?.[0]?.tool_call_id).toBe("one");
});

test("Hermes reads message usage and JiuwenSwarm scopes usage_metadata to a single execution", async () => {
  const marker = "EVALUATOR_MODEL_USAGE " + JSON.stringify(snapshot) + "\n";
  const hermes = await attempt();
  const file = join(hermes.paths.execution, "usage.json");
  await writeFile(file, JSON.stringify({ ...nativeUsage, evaluator_messages: [
    { role: "assistant", content: "ok", usage: { prompt_tokens: 100, completion_tokens: 9,
      prompt_tokens_details: { cached_tokens: 30 } } },
  ] }));
  await consumeHermes(processOutput(["ok"], marker), hermes, "", file);
  expect(await attributed(hermes)).toEqual([{ prompt_tokens: 100, completion_tokens: 9, cached_tokens: 30 }]);
  for (const execution of ["one", "other"]) {
    const context = await attempt();
    await consumeJiuwenswarm(processOutput([{ ok: true, events: [
      { payload: { event_type: "chat.delta", execution_id: "one", content: "ok" }, ok: true },
      { payload: { event_type: "chat.usage_metadata", execution_id: execution,
        metadata: { usage_metadata: { ...nativeUsage, cache_authoritative: true, cache_read_tokens: 80 } } }, ok: true },
      { payload: { event_type: "chat.final", execution_id: "one", answer: "ok" }, ok: true },
      { payload: { event_type: "chat.usage_summary", usage: nativeUsage }, ok: true },
    ] }], marker), context, "");
    expect(await attributed(context)).toEqual(execution === "one"
      ? [{ prompt_tokens: 400, completion_tokens: 40, cached_tokens: 80 }] : []);
  }
});

test.each(["openai-completions", "openai-responses"])("%s keeps per-model details separate and never prices missing fields", async api => {
  const context = await attempt();
  const chat = api === "openai-completions";
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await text(req));
    const usage = chat ? { prompt_tokens: 100, completion_tokens: 10, ...(!body.missing && {
      prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, completion_tokens_details: { reasoning_tokens: 7 },
    }) } : { input_tokens: 100, output_tokens: 10, ...(!body.missing && {
      input_tokens_details: { cached_tokens: 60 }, output_tokens_details: { reasoning_tokens: 7 },
    }) };
    if (!body.missing) Object.assign(usage, { cost_usd: 0.125 });
    const event = chat ? { usage } : { type: "response.completed", response: { usage } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(("data: " + JSON.stringify(event) + "\n\n").repeat(2));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing port");
  const relay = await startModelRelay({ api, baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    apiKey: "fixture", token: "local", captureUsage: true, outputDir: context.paths.execution });
  const send = async (model: string, missing = false) => {
    const response = await fetch(relay.endpoint + (chat ? "/chat/completions" : "/responses"), { method: "POST",
      headers: { authorization: "Bearer local" }, body: JSON.stringify({ model, stream: true, missing }) });
    expect(response.status).toBe(200);
    await response.text();
  };
  try {
    await Promise.all([send("parent"), send("child"), send("child")]);
    const first = usageSnapshot(relay.snapshot());
    const counts = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    const details = { ...counts, cacheReadTokens: 60, reasoningTokens: 7, costUsd: 0.125 };
    const combined = { inputTokens: 300, outputTokens: 30, totalTokens: 330,
      cacheReadTokens: 180, reasoningTokens: 21, costUsd: 0.375 };
    expect(first?.usage).toEqual({ ...combined, modelUsage: { parent: details,
      child: { inputTokens: 200, outputTokens: 20, totalTokens: 220, cacheReadTokens: 120, reasoningTokens: 14, costUsd: 0.25 } } });
    const interrupted = await collectAttemptAccounting(context.paths.root, { key: context.key, solve: null });
    expect(interrupted.usage).toEqual(combined);
    await send("unknown", true);
    const final = await relay.finish();
    expect(final.usage).toEqual({ ...parent, modelUsage: { ...first?.usage.modelUsage, unknown: counts } });
  } finally {
    relay.close();
    server.closeAllConnections();
    server.close();
  }
});

test("multi-step summaries keep the same model across attempts without doubling its cached input", () => {
  const counts = { ...parent, cacheReadTokens: 80, reasoningTokens: 12, costUsd: 0.25 };
  const usage = { ...counts, modelUsage: { main: counts } };
  const accounting = tokenMeters({ usage, cost: null, currency: null, complete: true });
  const steps = ["first", "second"].map(name => ({ name, startedAt: "", finishedAt: "", evidencePath: "",
    solve: { finalText: "ok", usage }, accounting, errors: [], verdict: null }));
  const total = { inputTokens: 800, outputTokens: 80, totalTokens: 880, cacheReadTokens: 160,
    reasoningTokens: 24, costUsd: 0.5 };
  expect(sumStepSolves(steps)?.usage).toEqual({ ...total, modelUsage: { main: total } });
});

test.each(["opencode", "minimaxcode"])("%s retains the relay ledger and model attribution on failure", async name => {
  const context = await attempt();
  const known = { ...expected, cacheReadTokens: 300, cacheWriteTokens: 0, reasoningTokens: 15 };
  const usage = { ...known, modelUsage: { test: known } };
  await writeFile(join(context.paths.execution, "model-usage.json"), JSON.stringify({ ...snapshot, usage: known }));
  const handle = processOutput([{ ...snapshot, usage }, { type: "evaluator.error", message: "no final answer" }]);
  await expect(consumeNativeCode(name, handle, context, [])).rejects.toMatchObject({ code: "SOLVER_RESULT_INCOMPLETE" });
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.extra).toMatchObject({ complete: false, status: "failed" });
  expect(doc?.final_metrics).toMatchObject({ total_prompt_tokens: 600, total_completion_tokens: 60,
    total_cached_tokens: 300, extra: { total_tokens: 660, authoritative: true, recovered: true,
      reasoning_tokens: 15, cache_write_tokens: 0, model_usage: usage.modelUsage } });
  const accounting = await collectAttemptAccounting(context.paths.root, { key: context.key, solve: null });
  expect(accounting.usage).toEqual(usage);
  expect(accounting.complete).toBe(false);
});

test("the MiniMax launcher publishes its last request ledger before reporting a CLI failure", async () => {
  const context = await attempt();
  const { root, execution } = context.paths;
  const installation = await nativeCodeInstallation("minimaxcode", context.signal);
  for (const { target, source } of installation.launcherFiles ?? []) {
    const destination = join(root, target);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
  await writeFile(join(root, "selected-cli.json"), JSON.stringify({ local: true, entry: resolve("tests/fixtures/failed-minimax.mjs") }));
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(JSON.parse(await text(req)).model);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "test", usage: { prompt_tokens: 400, completion_tokens: 40 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const child = promisify(execFile)(process.execPath, ["launch.mjs", join(root, "home")], { cwd: root, timeout: 10000 });
    child.child.stdin?.end(JSON.stringify({ baseUrl: "http://127.0.0.1:" + address.port + "/v1", api: "openai-completions",
      model: "test", token: "local", apiKey: "upstream", toolPolicy: {}, prompt: "hello", outputDir: execution }));
    const failure = await child.catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 1 });
    if (!(failure instanceof Error && "stdout" in failure && typeof failure.stdout === "string")) throw failure;
    const events = failure.stdout.trim().split("\n").map(line => JSON.parse(line) as { type: string });
    expect(events.map(event => event.type)).toEqual(["exec.completed", "evaluator.model_usage", "evaluator.error"]);
    expect(requests).toEqual(["test"]);
    expect(failure.stdout).not.toContain("upstream");
    const handle = { ...processOutput(events), done: Promise.resolve({ code: 1, signal: null }) };
    await expect(consumeNativeCode("minimaxcode", handle, context, [])).rejects.toMatchObject({ code: "SOLVER_RESULT_INCOMPLETE" });
    const doc = await readAtif(root, context.key, "agent/trajectory.json");
    expect(doc?.extra.complete).toBe(false);
    expect(doc?.final_metrics.extra).toMatchObject({ total_tokens: 440, recovered: true, model_usage: { test: parent } });
    expect(await collectAttemptAccounting(root, { key: context.key, solve: null })).toMatchObject({
      usage: { ...parent, modelUsage: { test: parent } }, complete: false,
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 15000);

test("a missing final frame recovers the last numeric checkpoint, without adding a partial frame", async () => {
  const context = await attempt();
  const checkpoint = { ...snapshot, usage: { ...expected, modelUsage: { untrusted: expected } } };
  await writeFile(join(context.paths.execution, "model-usage.json"), JSON.stringify(checkpoint));
  const handle = processOutput([{ ...snapshot, reported: 1, usage: parent }, { type: "evaluator.error" }]);
  await expect(consumeNativeCode("minimaxcode", handle, context, [])).rejects.toThrow();
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(doc?.final_metrics).toMatchObject({ total_prompt_tokens: 600, total_completion_tokens: 60, extra: { total_tokens: 660 } });
  expect(doc?.final_metrics.extra?.model_usage).toBeUndefined();
  expect(doc?.extra.complete).toBe(false);
});

test("Claude Code never prices a cumulative total containing an unpriced request", async () => {
  const priced = { ...parent, costUSD: 0.25, costBasis: "list" };
  const first = { ...success, result_index: 0, modelUsage: {
    unknown: { ...priced, costUSD: 5.604856, costBasis: "unknown" }, known: priced,
  } };
  const second = { ...success, result_index: 1, modelUsage: {
    unknown: { ...priced, costBasis: "managed" }, known: priced,
  } };
  for (const events of [[first], [first, second]]) {
    const context = await attempt();
    const result = await consumeClaudeCode(processOutput(events), context, "");
    expect(result.usage.totalTokens).toBe(880);
    expect(result.usage.costUsd).toBeUndefined();
    expect(result.usage.modelUsage?.unknown?.costUsd).toBeUndefined();
    expect(result.usage.modelUsage?.known?.costUsd).toBe(0.25);
    expect((await collectAttemptAccounting(context.paths.root, { key: context.key, solve: result })).cost).toBeNull();
  }
  expect((await consumeClaudeCode(processOutput([second]), await attempt(), "")).usage.costUsd).toBe(0.5);
});

const zIds = { sessionId: "parent", turnId: "turn" };
function zRequest(requestId: string, phase: "started" | "completed", usage?: object) {
  return { ...zIds, type: "session.updated", payload: { ...zIds, type: "model_request_" + phase, requestId, usage } };
}
function zChunk(assistantMessageId: string, kind: string, data = {}) {
  return { ...zIds, type: "model.streaming", payload: { kind, assistantMessageId, ...data } };
}
const zResult = [{ type: "turn.completed", payload: { resultType: "success" } }, { type: "result", response: "", usage: parent }];

test("ZCode attributes one request per message around a failed edit, parallel reads and duplicate summaries", async () => {
  const context = await attempt();
  const usage = { ...parent, cacheReadTokens: 200, reasoningTokens: 20 };
  const read = (id: string) => zChunk("m2", "tool_call", { toolName: "Read", toolCallId: id });
  const result = (toolCallId: string) => ({ type: "tool.updated", payload: { kind: "result", toolCallId, result: "ok" } });
  const handle = processOutput([
    zRequest("a", "started"), zChunk("m1", "start"), zChunk("m1", "reasoning_delta", { delta: "edit" }),
    zChunk("m1", "tool_call", { toolName: "Edit", toolCallId: "edit" }), zChunk("m1", "finish"),
    zRequest("a", "completed", usage), { type: "session.updated", payload: { usage } },
    { type: "tool.updated", payload: { kind: "error", toolCallId: "edit", error: { message: "invalid edit" } } },
    result("edit"), zRequest("b", "started"), zChunk("m2", "start"), read("read1"), read("read2"), zChunk("m2", "finish"),
    result("read2"), zRequest("b", "completed", { inputTokens: 200, outputTokens: 20 }), result("read1"),
    zRequest("b", "completed", usage), ...zResult, snapshot,
  ]);
  const solve = await consumeZCode(handle, context, []);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  expect(solve.usage).toEqual(expected);
  const messages = doc?.steps.filter(step => step.source === "agent");
  expect(messages).toHaveLength(2);
  expect(messages?.[0]).toMatchObject({ tool_calls: [{ tool_call_id: "edit" }],
    metrics: { prompt_tokens: 400, completion_tokens: 40, cached_tokens: 200, reasoning_tokens: 20 },
    observation: { results: [{ source_call_id: "edit", content: "invalid edit", extra: { isError: true } }] },
    extra: { invocation: { status: "error" } } });
  expect(messages?.[1]).toMatchObject({ tool_calls: [{ tool_call_id: "read1" }, { tool_call_id: "read2" }],
    metrics: { prompt_tokens: 200, completion_tokens: 20 } });
  expect(messages?.[1]?.observation?.results.map(o => o.source_call_id)).toEqual(["read2", "read1"]);
});

test("ZCode preserves streamed text once and refuses to meter a replayed message or request", async () => {
  const context = await attempt();
  const stream = (id: string, message: string) => [
    zRequest(id, "started"), zChunk(message, "start"), zChunk(message, "text_delta", { delta: "one" }),
    zChunk(message, "text_delta", { delta: " two" }), zChunk(message, "finish"), zRequest(id, "completed", parent),
  ];
  const events = [...stream("a", "m"), ...stream("a", "m2"), ...stream("b", "m"), ...zResult, snapshot];
  const solve = await consumeZCode(processOutput(events), context, []);
  const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
  const messages = doc?.steps.filter(step => step.source === "agent");
  expect(messages?.map(step => step.message)).toEqual(["one two", "one two", "one two"]);
  expect(messages?.filter(step => step.metrics)).toHaveLength(1);
  expect(JSON.stringify(doc?.extra.native_events)).not.toContain("text_delta");
  expect((await readFile(join(context.paths.execution, "session.jsonl"), "utf8")).match(/text_delta/gu)).toHaveLength(6);
  expect(solve.usage).toEqual(expected);
});

test.each(["child", "overlap", "mismatch", "unfinished", "ambiguous"])("ZCode omits %s usage without a unique message owner", async mode => {
  const context = await attempt();
  await consumeZCode(processOutput([zRequest("a", "started"), zChunk("m", "start"),
    ...(mode === "overlap" ? [zRequest("b", "started")] : []),
    { ...zChunk("m", "text_delta", { delta: "ok" }), ...(mode === "child" && { sessionId: "child" }) },
    ...(mode === "unfinished" ? [] : [zChunk(mode === "mismatch" ? "n" : "m", "finish")]),
    zRequest(mode === "ambiguous" ? "other" : "a", "completed", parent), ...zResult, snapshot,
  ]), context, []);
  expect(await attributed(context)).toEqual([]);
});

test("progress frames stay in the native session without generating ATIF steps or duplicate text", async () => {
  const item = (phase: string, id: string, data: object) => ({ type: "item." + phase,
    item: { type: id === "answer" ? "agent_message" : "reasoning", id, ...data } });
  const update = (data: object) => ({ type: "acp.message", message: { params: { update: {
    sessionUpdate: "tool_call_update", toolCallId: "t", ...data,
  } } } });
  const repeat = (event: object) => Array.from({ length: 100 }, () => event);
  const examples = {
    minimaxcode: [item("started", "r", {}), ...repeat(item("updated", "r", { contentDelta: "x" })),
      item("completed", "r", { content: "full reasoning" }), item("updated", "answer", { contentDelta: "o" }),
      item("completed", "answer", { content: "ok" }), item("updated", "partial", { contentDelta: "unfinished" })],
    kimicode: [update({ sessionUpdate: "tool_call", title: "Task" }), ...repeat(update({ status: "in_progress", content: [] })),
      update({ rawInput: { key: 1 } }), update({ status: "failed", rawOutput: "tool failed" })],
    claudecode: [...repeat({ type: "system", subtype: "thinking_tokens", estimated_tokens: 150 }), success],
  };
  for (const [name, events] of Object.entries(examples)) {
    const context = await attempt();
    const records = name === "claudecode" ? events : [...events, { type: "evaluator.result", finalText: "ok" }];
    if (name === "claudecode") await consumeClaudeCode(processOutput(records), context, "");
    else await consumeNativeCode(name, processOutput(records), context, []);
    expect((await readFile(join(context.paths.execution, "session.jsonl"), "utf8")).trim().split("\n")).toHaveLength(records.length);
    const doc = await readAtif(context.paths.root, context.key, "agent/trajectory.json");
    expect(doc?.steps.length).toBeLessThan(8);
    expect(doc?.extra.native_events?.length ?? 0).toBeLessThan(8);
    if (name === "minimaxcode") expect(doc?.steps.filter(step => step.source === "agent")).toMatchObject([
      { reasoning_content: "full reasoning" }, { message: "ok" }, { reasoning_content: "unfinished" },
    ]);
    if (name === "kimicode") expect(doc?.steps.find(s => s.tool_calls)).toMatchObject({
      tool_calls: [{ tool_call_id: "t", arguments: { key: 1 } }],
      observation: { results: [{ source_call_id: "t", content: "tool failed", extra: { status: "error" } }] },
    });
  }
});
