import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { CommandSpec, EnvironmentSession, ProcessHandle } from "../../src/core/contracts/environment.js";
import type { ServiceBinding } from "../../src/core/contracts/plugin.js";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import { NativeCodeSolver, parseNativeCodeConfig } from "../../src/domains/harness/solvers/native-code.js";
import { consumeNativeCode } from "../../src/runtimes/shared/native-code-protocol.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../../src/runtimes/shared/native-code-runtime.js";

const names = ["qwencode", "kimicode", "minimaxcode", "opencode"] as const;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const binding: ServiceBinding = { model: { name: "fixture", endpoint: "https://fixture.invalid/v1", api: "openai-completions", provider: null }, auth: { value: "fixture-secret", reference: null } };

test.each(names)("%s validates tool policies and native step limits", name => {
  expect(parseNativeCodeConfig(name, { tools: "default", webSearch: "default", maxTurns: 2000 })).toEqual({ maxTurns: 2000 });
  expect(parseNativeCodeConfig(name, { tools: "none", webFetch: "disabled" })).toEqual({ tools: "none", webFetch: "disabled" });
  for (const value of [0, -1, 1.5, "2000", Number.MAX_SAFE_INTEGER + 1]) expect(() => parseNativeCodeConfig(name, { maxTurns: value })).toThrow();
  expect(parseNativeCodeConfig(name, { maxTokens: 2 })).toEqual({ maxTokens: 2 });
  expect(() => parseNativeCodeConfig(name, { webFetch: false })).toThrow(/default, disabled or enabled/u);
});

test.each(names)("%s ships a locked CLI and its launch dependencies", async name => {
  const installation = await nativeCodeInstallation(name, new AbortController().signal);
  const manifest = installation.files.find(file => file.target === "package.json");
  const lock = installation.files.find(file => file.target === "package-lock.json");
  if (!manifest || !lock) throw Error("Missing runtime manifests");
  const pkg = JSON.parse(await readFile(manifest.source, "utf8"));
  const locked = JSON.parse(await readFile(lock.source, "utf8"));
  if (name === "opencode") {
    expect(pkg.dependencies).toEqual({ "opencode-ai": nativeCodeVersions[name] });
    const sdk = installation.files.find(file => file.target === "plugin-sdk/package.json")!;
    const sdkLock = installation.files.find(file => file.target === "plugin-sdk/package-lock.json")!;
    const sdkDependencies = JSON.parse(await readFile(sdk.source, "utf8")).dependencies;
    expect(sdkDependencies).toEqual({ "@opencode-ai/plugin": nativeCodeVersions[name], "@vscode/ripgrep": "1.18.0" });
    expect(JSON.parse(await readFile(sdkLock.source, "utf8")).packages[""].dependencies).toEqual(sdkDependencies);
  } else {
    expect(Object.values(pkg.dependencies)).toEqual([nativeCodeVersions[name]]);
  }
  expect(locked.packages[""].dependencies).toEqual(pkg.dependencies);
  for (const file of installation.files) expect((await readFile(file.source)).length).toBeGreaterThan(0);
});

test.each(names)("%s binds service controls and does not pretend an unavailable search works", name => {
  const service = { ...binding, model: { ...binding.model, maxTokens: 70000, reasoningEffort: "low" as const } };
  const solver = new NativeCodeSolver(name, service, { tools: "none", maxTurns: 2 });
  expect(solver.inputModalities).toContain("image");
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
    const cli = new NativeCodeSolver(name, { ...service, model: { ...service.model, api } });
    expect(cli.inputModalities.includes("pdf")).toBe(name === "opencode" || (name === "qwencode" && api !== "openai-responses"));
  }
  expect(() => new NativeCodeSolver(name, { ...binding, model: { ...binding.model, api: "unsupported" } })).toThrow(/requires api/u);
  expect(() => new NativeCodeSolver(name, service, { webSearch: "enabled" })).not.toThrow();
});

test("Qwen Code rejects a service tier unavailable in its native effort selector", () => {
  expect(() => new NativeCodeSolver("qwencode", { ...binding, model: { ...binding.model, reasoningEffort: "minimal" } }))
    .toThrow(/Qwen Code does not offer reasoningEffort: minimal/u);
});

async function context(): Promise<AttemptContext> {
  const root = await mkdtemp(join(tmpdir(), "native-code-protocol-"));
  roots.push(root);
  return { key: { runId: "r", unitId: "t", attemptId: "a" }, paths: { root, execution: root, validation: root, products: root }, signal: new AbortController().signal };
}

async function* chunks(...events: object[]) { yield Buffer.from(events.map(event => JSON.stringify(event) + "\n").join("")); }
function handle(events: object[], code = 0): ProcessHandle {
  return { stdout: chunks(...events), stderr: chunks(), done: Promise.resolve({ code, signal: null }), stop: vi.fn(async () => {}) };
}

test("native code protocol keeps raw turns, final text and missing usage separate", async () => {
  const ctx = await context();
  const result = await consumeNativeCode("kimicode", handle([
    { type: "acp.message", message: { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Intermediate" } } } } },
    { type: "evaluator.result", finalText: "Final answer", usage: { inputTokens: 12, outputTokens: 3 } },
  ]), ctx, ["fixture-secret"]);
  expect(result).toEqual({ finalText: "Final answer", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } });
  expect(await readFile(join(ctx.paths.execution, "session.jsonl"), "utf8")).toContain("Intermediate");
  const missing = await consumeNativeCode("opencode", handle([{ type: "evaluator.result", finalText: "42", usage: {} }]), await context(), []);
  expect(missing.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null });
});

test("native CLI failures, duplicate finals and missing finals never become scored answers", async () => {
  await expect(consumeNativeCode("opencode", handle([{ type: "evaluator.error", message: "401 authentication failed" }], 1), await context(), [])).rejects.toMatchObject({ code: "MODEL_AUTH_FAILED" });
  await expect(consumeNativeCode("qwencode", handle([]), await context(), [])).rejects.toMatchObject({ code: "SOLVER_RESULT_INCOMPLETE" });
  await expect(consumeNativeCode("minimaxcode", handle([{ type: "evaluator.result", finalText: "a" }, { type: "evaluator.result", finalText: "b" }]), await context(), [])).rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
});

test.each(names)("%s passes the selected service and gateway only through stdin", async name => {
  const ctx = await context();
  let command: CommandSpec | undefined;
  const session: EnvironmentSession = {
    id: "fixture", workdir: "/workspace", executionOutputDir: "/output", validationOutputDir: "/private", metadata: {},
    runtime: { root: "/runtime", stateRoot: "/state", persistent: false, identity: "fixture" },
    modelEndpoint: { originEndpoint: "https://fixture.invalid/v1", baseUrl: "http://model-gateway/v1" },
    start: vi.fn(async input => { command = input; return handle([{ type: "evaluator.result", finalText: "Answer: A", usage: { inputTokens: 12, outputTokens: 3 } }]); }),
    upload: vi.fn(), download: vi.fn(), exportState: vi.fn(), restoreState: vi.fn(), dispose: vi.fn(),
  };
  const solver = new NativeCodeSolver(name, { ...binding, model: { ...binding.model, maxTokens: 70000, reasoningEffort: "low" } }, { tools: "none", maxTurns: 2000 });
  expect(await solver.solve({ id: "t", prompt: "question" }, session, ctx)).toMatchObject({ finalText: "Answer: A", usage: { totalTokens: 15 } });
  if (!command || !command.input) throw Error("No launch command");
  expect(JSON.parse(Buffer.from(command.input).toString("utf8"))).toMatchObject({ apiKey: binding.auth.value, model: "fixture", api: "openai-completions",
    baseUrl: "http://model-gateway/v1", reasoningEffort: "low", maxTokens: 70000, maxTurns: 2000, toolPolicy: { tools: "none" } });
  expect(command.executable).toBe("node");
  expect(command.env).toMatchObject({
    HOME: expect.stringMatching(/^\/state\/native\/attempt-/), USERPROFILE: command.args[1],
    XDG_CONFIG_HOME: command.args[1] + "/config", XDG_DATA_HOME: command.args[1] + "/data",
    XDG_CACHE_HOME: expect.stringMatching(/^\/state\/scratch\//), TMPDIR: expect.stringMatching(/^\/state\/scratch\//),
  });
  expect(JSON.stringify({ args: command.args, env: command.env })).not.toContain(binding.auth.value);
});


test("ACP late arguments and content-only results survive in the matching ATIF step", async () => {
  const attempt = await context();
  const update = (data: object) => ({ type: "acp.message", message: { params: { update: { toolCallId: "r1", ...data } } } });
  const events = [
    update({ sessionUpdate: "tool_call", title: "ReadFile", status: "pending", rawInput: {} }),
    update({ sessionUpdate: "tool_call_update", status: "in_progress", rawInput: { path: "marker.txt" } }),
    update({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: "",
      content: [{ type: "content", content: { type: "text", text: "marker" } }] }),
    { type: "evaluator.result", finalText: "marker", usage: {} },
  ];
  await consumeNativeCode("qwencode", handle(events), attempt, []);
  const doc = JSON.parse(await readFile(join(attempt.paths.execution, "trajectory.json"), "utf8"));
  expect(doc.extra.native_events).toEqual(events);
  expect(doc.steps.find((step: { tool_calls?: unknown }) => step.tool_calls)).toMatchObject({
    tool_calls: [{ tool_call_id: "r1", function_name: "ReadFile", arguments: { path: "marker.txt" } }],
    observation: { results: [{ source_call_id: "r1", content: "marker" }] },
  });
});
