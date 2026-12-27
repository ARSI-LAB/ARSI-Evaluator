import { executionAccess } from "../../src/core/validation/environment-access.js";
import type { AtifTrajectory } from "../../src/core/artifacts/atif.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mkdtemp, mkdir, rm, cp } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import type { AttemptContext, AttemptKey, RuntimePaths, ComponentActivity, EnvironmentSession, ProcessHandle, PublicTask, RuntimeInstallation } from "../../src/index.js";
import { packageManagerCli } from "../../src/infrastructure/network/package-manager.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";
import { parseRunnerInput, projectRunnerInput } from "../../src/runtimes/pi/protocol.js";
import { run } from "../../src/runtimes/pi/runner.js";
import { preparePi } from "../../src/runtimes/pi/prepare.js";
import { inspect as inspectPi } from "../../src/runtimes/pi/assets/resources.mjs";
import { TrajectoryWriter } from "../../src/core/artifacts/trajectory.js";
import { SimpleAgentSolver } from "../../src/domains/harness/solvers/simpleagent.js";
import { loadConfig } from "../../src/application/config.js";
import { loadBuiltinRuntimeDigest } from "../../src/infrastructure/provenance/builtin-runtime.js";
import { taskMcpServer } from "../fixtures/task-mcp-server.js";

const fixtureRoot = resolve("tests/fixtures");
let root: string;
let statePath: string;
let server: ChildProcess;
let endpoint: string;

async function firstLine(stream: NodeJS.ReadableStream): Promise<string> {
  let buffered = "";
  for await (const part of stream) {
    buffered += Buffer.from(part as Uint8Array).toString("utf8");
    const newline = buffered.indexOf("\n");
    if (newline >= 0) return buffered.slice(0, newline);
  }
  throw new Error("model server exited before reporting its port");
}

async function paths(name: string): Promise<RuntimePaths> {
  const base = join(root, name);
  const result = {
    root: base,
    execution: join(base, "agent"),
    validation: join(base, "verifier"),
    products: join(base, "artifacts"),
  };
  await Promise.all(Object.values(result).map(path => mkdir(path, { recursive: true })));
  return result;
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await stat(path).then(value => value.size > 0, () => false)) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitForText(path: string, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await readFile(path, "utf8").then(value => value.includes(expected), () => false)) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  throw new Error(`timed out waiting for ${expected} in ${path}`);
}

async function* chunks(...values: string[]): AsyncIterable<Uint8Array> {
  for (const value of values) yield Buffer.from(value, "utf8");
}

function fakeSession(rootPath: string, stdout: string): EnvironmentSession {
  const processHandle: ProcessHandle = {
    stdout: chunks(stdout),
    stderr: chunks(""),
    done: Promise.resolve({ code: 0, signal: null }),
    async stop() {},
  };
  return {
    id: "fake",
    workdir: rootPath,
    executionOutputDir: rootPath,
    validationOutputDir: rootPath,
    metadata: { kind: "local" },
    runtime: { root: rootPath, stateRoot: join(rootPath, "state"), persistent: true, identity: "fixture-runtime" },
    async start() { return processHandle; },
    async upload() {},
    async download() {},
    async exportState() { throw new Error("unused"); },
    async restoreState() {},
    async dispose() {},
  };
}

function remoteSession(
  commands: Parameters<EnvironmentSession["start"]>[0][],
  uploads: string[],
  prepared = true,
): EnvironmentSession {
  return {
    id: "remote",
    workdir: "/workspace",
    executionOutputDir: "/output/agent",
    validationOutputDir: "/output/verifier",
    metadata: { kind: "docker" },
    ...(prepared ? { runtime: { root: "/opt/evaluator-agent", stateRoot: "/opt/evaluator-agent/state", persistent: false, identity: "fixture-runtime" } } : {}),
    async start(command) {
      if (command.args[0] !== "-e") commands.push(command);
      return {
        stdout: chunks(`${JSON.stringify({ schemaVersion: 1, type: "result", result: { finalText: "done", usage: { inputTokens: null, outputTokens: null, totalTokens: null } } })}\n`),
        stderr: chunks(""),
        done: Promise.resolve({ code: 0, signal: null }),
        async stop() {},
      };
    },
    async upload(_source, target) { uploads.push(target); },
    async download() {},
    async exportState() { throw new Error("unused"); },
    async restoreState() {},
    async dispose() {},
  };
}

async function prepareSimpleAgent(
  environment: LocalEnvironment,
  solver: SimpleAgentSolver,
  attemptPaths: RuntimePaths,
  context: AttemptContext,
  initialFiles: { source: string; target: string }[] = [],
) {
  const installation = await portableInstallation(solver, context.signal);
  const session = await environment.prepare({
    workdir: ".",
    image: null,
    initialFiles,
    runtime: solver.requirements(),
    installation,
  }, attemptPaths, executionAccess, context.signal);
  const prepared = await solver.prepare!(session, context);
  return { session, prepared };
}

async function portableInstallation(solver: SimpleAgentSolver, signal: AbortSignal): Promise<RuntimeInstallation> {
  const installation = { ...await solver.runtimeInstallation(signal) };
  // Exercise the packaged runtime on the host filesystem. Loading the source
  // checkout through WSL's Windows mount can consume the whole solve timeout.
  delete installation.localRoot;
  return installation;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "simpleagent-test-"));
  statePath = join(root, "requests.jsonl");
  server = spawn(process.execPath, [join(fixtureRoot, "model-server.mjs"), statePath], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const startup = JSON.parse(await firstLine(server.stdout!)) as { port: number };
  endpoint = `http://127.0.0.1:${startup.port}/v1`;
  // Dependency installation is suite setup; attempts retain their original
  // execution/cancellation budgets and still run the real isolated Pi runner.
  const solver = new SimpleAgentSolver(
    { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
    { value: "fixture-setup-key", reference: null },
  );
  const signal = AbortSignal.timeout(180_000);
  await new LocalEnvironment().installRuntime(await portableInstallation(solver, signal), signal);
}, 240_000);

afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([once(server, "exit"), new Promise(resolveWait => setTimeout(resolveWait, 2_000))]);
  }
  if (root) await rm(root, { recursive: true, force: true });
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("simpleagent runner", () => {
  test.skipIf(process.platform === "win32")("honors the explicit Bash path before starting a model session", async () => {
    vi.stubEnv("ARSI_EVALUATOR_BASH_PATH", join(root, "missing-shell"));
    await expect(run(projectRunnerInput({
      key: { runId: "run", unitId: "shell", attemptId: "attempt" },
      input: { id: "shell", prompt: "unused" },
      model: { name: "fixture", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "fixture", reference: null },
      workdir: root,
      outputDir: join(root, "invalid-shell"),
    }))).rejects.toThrow(/ARSI_EVALUATOR_BASH_PATH/u);
  });

  test("projects only public task fields into runner stdin", () => {
    const input = { id: "task", prompt: "public", verification: { answer: "private" } };
    const projected = projectRunnerInput({
      key: { runId: "run", unitId: "task", attemptId: "attempt" },
      input,
      model: { name: "fixture", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "secret", reference: "MODEL_KEY" },
      workdir: "/work",
      outputDir: "/output",
    });
    expect(projected.input).toEqual({ id: "task", prompt: "public" });
    expect(JSON.stringify(projected)).not.toContain("private");
  });

  test("projects and validates the model retry budget", () => {
    const base = {
      key: { runId: "run", unitId: "task", attemptId: "attempt" },
      input: { id: "task", prompt: "public" },
      auth: { value: "secret", reference: null },
      workdir: "/work",
      outputDir: "/output",
    };
    const projected = projectRunnerInput({
      ...base,
      model: { name: "fixture", endpoint, provider: null, api: "openai-completions", retry: { maxAttempts: 2 } },
    });
    expect(projected.model.retry).toEqual({ maxAttempts: 2 });
    const plain = projectRunnerInput({ ...base, model: { name: "fixture", endpoint, provider: null, api: "openai-completions" } });
    expect(plain.model.retry).toBeUndefined();
    expect(parseRunnerInput(plain).model.retry).toBeUndefined();
    expect(parseRunnerInput(projected).model.retry).toEqual({ maxAttempts: 2 });
    expect(() => parseRunnerInput({ ...projected, model: { ...projected.model, retry: { maxAttempts: 0 } } })).toThrow(/maxAttempts/);
    expect(() => parseRunnerInput({ ...projected, model: { ...projected.model, retry: { backoff: "exponential" } } })).toThrow(/unknown field/);
  });

  test("projects and validates the shell tool policy", () => {
    const base = {
      key: { runId: "run", unitId: "task", attemptId: "attempt" },
      input: { id: "task", prompt: "public" },
      model: { name: "fixture", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "secret", reference: null },
      workdir: "/work",
      outputDir: "/output",
    };
    const plain = projectRunnerInput(base);
    expect(plain.toolPolicy).toBeUndefined();
    expect(parseRunnerInput(plain).toolPolicy).toBeUndefined();

    const projected = projectRunnerInput({
      ...base,
      toolPolicy: { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300 },
      piConfigDir: "/opt/evaluator-agent/pi-config",
      piSettings: { office: { enabled: true, readOnly: false } },
    });
    expect(parseRunnerInput(projected)).toMatchObject({
      toolPolicy: { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300 },
      piConfigDir: "/opt/evaluator-agent/pi-config",
      piSettings: { office: { enabled: true, readOnly: false } },
    });
    expect(() =>
      parseRunnerInput({ ...projected, toolPolicy: { shellTimeoutSeconds: 0, shellMaxTimeoutSeconds: 300 } }),
    ).toThrow(/shellTimeoutSeconds/);
    expect(() =>
      parseRunnerInput({ ...projected, toolPolicy: { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 90 } }),
    ).toThrow(/shellMaxTimeoutSeconds/);
    expect(() =>
      parseRunnerInput({ ...projected, toolPolicy: { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300, extra: true } }),
    ).toThrow(/unknown field/);
  });

  test("runs isolated concurrent sessions through the Environment boundary", async () => {
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      vi.stubEnv("PATH", [dirname(process.execPath), join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";"));
      vi.stubEnv("ARSI_EVALUATOR_BASH_PATH", join(root, "no-git-bash"));
    }
    const workspaceRoot = join(root, "workspaces");
    await mkdir(workspaceRoot, { recursive: true });
    const environment = new LocalEnvironment(workspaceRoot);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const cases = [
      { name: "alpha", key: "key-alpha" },
      { name: "beta", key: "key-beta" },
    ];

    const running = await Promise.all(cases.map(async ({ name, key }) => {
      const attemptPaths = await paths(name);
      const attemptKey: AttemptKey = { runId: "run", unitId: name, attemptId: "attempt-1" };
      const solver = new SimpleAgentSolver(model, { value: key, reference: null });
      const activities: ComponentActivity[] = [];
      const context = { key: attemptKey, paths: attemptPaths, signal: new AbortController().signal,
        activity: (event: ComponentActivity) => { activities.push(event); } };
      const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context, [
          { source: join(fixtureRoot, "pi-isolation", "AGENTS.md"), target: "AGENTS.md" },
          { source: join(fixtureRoot, "pi-isolation", ".pi", "extensions", "workspace.js"), target: ".pi/extensions/workspace.js" },
      ]);
      const input: PublicTask = { id: name, prompt: `complete ${name}` };
      const promise = prepared.solve(input, context);
      return { name, key, attemptKey, attemptPaths, session, promise, activities };
    }));

    await Promise.all(running.map(item => waitForFile(join(item.attemptPaths.execution, "trajectory.json"))));
    const results = await Promise.all(running.map(item => item.promise));

    const observations = { tokenAccounting: { source: "model-relay", complete: true, requests: 2, reported: 2 } };
    const counts = { inputTokens: 24, outputTokens: 12, totalTokens: 36 };
    const usage = { ...counts, modelUsage: { "fixture-model": counts } };
    expect(results).toEqual([
      { observations, finalText: "Answer: alpha", usage },
      { observations, finalText: "Answer: beta", usage },
    ]);
    try {
      for (const item of running) {
        expect(item.activities.some(event => event.message?.includes("tool"))).toBe(true);
        expect(item.activities.some(event => event.message?.includes("model"))).toBe(true);
        expect(JSON.stringify(item.activities)).not.toContain(item.key);
        expect(JSON.stringify(item.activities)).not.toContain(`Answer: ${item.name}`);
        const trajectoryText = await readFile(join(item.attemptPaths.execution, "trajectory.json"), "utf8");
        expect(trajectoryText.endsWith("\n")).toBe(true);
        const events = JSON.parse(trajectoryText) as AtifTrajectory;
        expect(events.extra.complete).toBe(true);
        expect(events.steps.flatMap(step => step.metrics ? [step.metrics.prompt_tokens, step.metrics.completion_tokens] : []))
          .toEqual([11, 7, 13, 5]);
        expect(events.steps.some(step => JSON.stringify(step.tool_calls ?? []).includes("marker.txt"))).toBe(true);
        const nativeSession = await readFile(join(item.attemptPaths.execution, "session.jsonl"), "utf8");
        expect(nativeSession).toMatch(/"type":"session"/u);
        expect(nativeSession.endsWith("\n")).toBe(true);
        expect(nativeSession).not.toContain(item.key);
        expect(await readFile(join(item.session.workdir, "marker.txt"), "utf8")).toBe(item.name);
        expect(await stat(join(item.session.workdir, ".arsi-evaluator-runtime")).then(() => true, () => false)).toBe(false);
        expect(trajectoryText).not.toContain(item.key);
        expect(await readFile(join(item.session.workdir, "workspace-extension.txt"), "utf8")).toBe("loaded");
      }
    } finally {
      await Promise.all(running.map(item => item.session.dispose(new AbortController().signal)));
    }

    const requests = (await readFile(statePath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    for (const request of requests) {
      const tools = request.body.tools.map((tool: { function: { name: string } }) => tool.function.name);
      expect(tools).toContain(process.platform === "win32" ? "powershell" : "bash");
      expect(tools).not.toContain(process.platform === "win32" ? "bash" : "powershell");
    }
    expect(new Set(requests.map(request => request.authorization))).toEqual(new Set(["Bearer key-alpha", "Bearer key-beta"]));
    expect(requests.every(request => request.body.model === "fixture-model")).toBe(true);
    expect(requests.every(request => request.body.max_tokens === undefined && request.body.max_completion_tokens === undefined)).toBe(true);
    expect(requests.filter(request => request.authorization === "Bearer key-alpha").every(request => !JSON.stringify(request.body).includes("beta"))).toBe(true);
    expect(requests.filter(request => request.authorization === "Bearer key-beta").every(request => !JSON.stringify(request.body).includes("alpha"))).toBe(true);
  }, 30_000);

  test.each([
    { kind: "thinking", maxTokens: undefined, expected: 256 },
    { kind: "text", maxTokens: 32768, expected: 32768 },
  ])("returns provider or explicit truncated output with a warning for $kind", async ({ kind, maxTokens, expected }) => {
    const attemptPaths = await paths(`token-limit-${kind}`);
    const configPath = join(attemptPaths.root, "playbook.yaml");
    await writeFile(configPath, JSON.stringify({
      services: {
        default: { model: "fixture-model", base_url: endpoint, api: "openai-completions", api_key: "${LIMIT_KEY}", maxTokens },
      },
      benchmark: { name: "gsm8k" }, evaluation: { solver: { name: "simpleagent", service: "default" } },
      environment: { name: "local" },
      output: { directory: "./out" },
    }));
    const config = await loadConfig(configPath, {}, { LIMIT_KEY: "key-limit" });
    const solver = new SimpleAgentSolver(config.experiment.services.default!, config.auths.default!);
    const workspaceRoot = join(root, `limit-workspaces-${kind}`);
    await mkdir(workspaceRoot);
    const environment = new LocalEnvironment(workspaceRoot);
    const warnings: { code: string; message: string }[] = [];
    const context = { key: { runId: "run", unitId: kind, attemptId: "attempt" }, paths: attemptPaths,
      signal: new AbortController().signal, warning: (value: { code: string; message: string }) => warnings.push(value) };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    try {
      const result = await prepared.solve({ id: kind, prompt: `token-limit-${kind}` }, context);
      expect(result.finalText).toBe(kind === "thinking" ? "" : "Partial answer");
      expect(warnings).toContainEqual({
        code: "SOLVER_OUTPUT_LIMIT",
        message: expect.stringMatching(new RegExp(`stopReason=length.*model.maxTokens=${maxTokens ?? "provider-default"}.*outputTokens=${expected}`)),
      });
      const trajectory = JSON.parse(await readFile(join(attemptPaths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
      expect(trajectory.extra.complete).toBe(true);
      expect(trajectory.steps.some(event => event.extra?.type === "warning")).toBe(true);
      expect(trajectory.steps.some(event => event.extra?.type === "error")).toBe(false);
      const requests = (await readFile(statePath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      const request = requests.at(-1);
      expect(request.body.max_tokens ?? request.body.max_completion_tokens).toBe(maxTokens);
      if (maxTokens === undefined) {
        expect(request.body).not.toHaveProperty("max_tokens");
        expect(request.body).not.toHaveProperty("max_completion_tokens");
      }
      expect(await readFile(join(attemptPaths.execution, "stderr.log"), "utf8")).toContain("SOLVER_OUTPUT_LIMIT");
    } finally {
      await session.dispose(new AbortController().signal);
    }
  }, 30_000);

  test.each(["token-limit-tool", "context-overflow"])("Harness handles %s without executing truncated tool arguments", async scenario => {
    const attemptPaths = await paths(scenario);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const solver = new SimpleAgentSolver(model, { value: `key-${scenario}`, reference: null });
    const workspace = join(root, `workspace-${scenario}`); await mkdir(workspace);
    const environment = new LocalEnvironment(workspace);
    const warnings: { code: string; message: string }[] = [];
    const context = { key: { runId: "run", unitId: scenario, attemptId: "a" }, paths: attemptPaths,
      signal: AbortSignal.timeout(25_000), warning: (item: { code: string; message: string }) => warnings.push(item) };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    try {
      const prompt = scenario === "context-overflow" ? `${scenario}\n${"task context ".repeat(12_000)}` : scenario;
      const result = await prepared.solve({ id: scenario, prompt }, context);
      expect(result.finalText).toBe("Answer: alpha");
      expect(await stat(join(session.workdir, "truncated-marker.txt")).then(() => true, () => false)).toBe(false);
      const native = await readFile(join(attemptPaths.execution, "session.jsonl"), "utf8");
      const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        .filter(item => item.authorization === `Bearer key-${scenario}`);
      if (scenario === "token-limit-tool") {
        expect(warnings).toEqual([expect.objectContaining({ code: "SOLVER_OUTPUT_LIMIT" })]);
        expect(requests).toHaveLength(2); // Ordinary next turn after failed truncated tools.
        expect(native).not.toContain('"type":"compaction"');
        expect(native).toContain('"stopReason":"length"');
      } else {
        expect(native).toContain('"type":"compaction"');
        const counts = { inputTokens: 124, outputTokens: 32, totalTokens: 156 };
        expect(result.usage).toEqual({ ...counts, modelUsage: { "fixture-model": counts } });
        const trajectory = JSON.parse(await readFile(join(attemptPaths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
        expect(trajectory.final_metrics).toMatchObject({ total_prompt_tokens: 124, total_completion_tokens: 32, extra: { total_tokens: 156 } });
        expect(warnings).toHaveLength(0);
      }
    } finally { await session.dispose(new AbortController().signal); }
  }, 35_000);

  test("plain Pi offers direct fetch with MCP off and enforces the task allowlist", async () => {
    const attemptPaths = await paths("plain-pi-capabilities");
    const workspace = join(root, "plain-pi-workspace");
    await mkdir(workspace);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const auth = { value: "key-plain-pi-capabilities", reference: null };
    const solver = new SimpleAgentSolver(model, auth, undefined, undefined, { webFetch: "enabled", webSearch: "disabled", mcp: "disabled", subagent: "disabled" });
    const warnings: string[] = [];
    const context = { paths: attemptPaths, key: { runId: "run", unitId: "caps", attemptId: "a" },
      signal: AbortSignal.timeout(25000), warning: ({ message }: { message: string }) => warnings.push(message) };
    const { session, prepared } = await prepareSimpleAgent(new LocalEnvironment(workspace), solver, attemptPaths, context);
    try {
      Object.defineProperty(session, "executionNetwork", { value: { kind: "allowlist", allowedHosts: ["example.org"] } });
      await prepared.solve({ id: "caps", prompt: "call web_fetch https://example.com/" }, context);
      const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        .filter(request => request.authorization === "Bearer " + auth.value);
      const names = requests[0]?.body.tools.map((tool: { function: { name: string } }) => tool.function.name);
      expect(names).toContain("web_fetch");
      expect(names).not.toContain("web_search");
      expect(requests[1]?.body.messages).toContainEqual(expect.objectContaining({
        role: "tool", content: expect.stringContaining("outside the task network allowlist"),
      }));
      expect(warnings).toContainEqual(expect.stringMatching(/simpleagent.*subagent: disabled.*no built-in/u));
    } finally {
      await session.dispose(new AbortController().signal);
    }
  }, 30000);

  test("no-tools requests stay empty after a model attempts a shell call", async () => {
    const attemptPaths = await paths("no-tools");
    const workspace = join(root, "no-tools-workspace");
    await mkdir(workspace);
    const input = projectRunnerInput({
      key: { runId: "run", unitId: "no-tools", attemptId: "attempt" },
      input: { id: "no-tools", prompt: "Complete alpha" },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "key-no-tools", reference: null },
      workdir: workspace,
      outputDir: attemptPaths.execution,
      toolAccess: { tools: "none" },
    });
    expect((await run(input)).finalText).toBe("Answer: alpha");
    expect(await stat(join(workspace, "marker.txt")).then(() => true, () => false)).toBe(false);
    const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      .filter(request => request.authorization === "Bearer key-no-tools");
    expect(requests).toHaveLength(2);
    expect(requests.every(request => (request.body.tools ?? []).length === 0)).toBe(true);
  });

  test("rejects malformed and missing terminal protocol messages", async () => {
    const attemptPaths = await paths("protocol-errors");
    const context = {
      key: { runId: "run", unitId: "protocol", attemptId: "attempt" },
      paths: attemptPaths,
      signal: new AbortController().signal,
    };
    const solver = new SimpleAgentSolver(
      { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      { value: "secret", reference: null },
    );
    await expect(solver.solve({ id: "task", prompt: "task" }, fakeSession(root, "not-json\n"), context))
      .rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
    await expect(solver.solve({ id: "task", prompt: "task" }, fakeSession(root, ""), context))
      .rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
  });

  test.each([undefined, "0", "1"])("uses target POSIX paths without injecting HTTP/2 policy (%s) for a non-local Linux session", async value => {
    vi.stubEnv("EVALUATOR_HTTP2", value);
    const attemptPaths = await paths("remote-paths");
    const commands: Parameters<EnvironmentSession["start"]>[0][] = [];
    const uploads: string[] = [];
    const solver = new SimpleAgentSolver(
      { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      { value: "secret", reference: null },
    );
    await expect(solver.solve({ id: "task", prompt: "task" }, remoteSession(commands, uploads), {
      key: { runId: "run", unitId: "remote", attemptId: "attempt" },
      paths: attemptPaths,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ finalText: "done" });
    expect(uploads).toEqual([]);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.args).toEqual(["/opt/evaluator-agent/dist/runtimes/pi/runner.js"]);
    const env = commands[0]?.env;
    expect(env).toMatchObject({
      HOME: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/native\/attempt-/),
      USERPROFILE: env?.HOME, XDG_CONFIG_HOME: env?.HOME + "/config", XDG_DATA_HOME: env?.HOME + "/data",
      PI_CODING_AGENT_DIR: env?.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
      TMPDIR: expect.stringMatching(/^\/opt\/evaluator-agent\/state\/scratch\//),
    });
    expect(env).not.toHaveProperty("EVALUATOR_HTTP2");
  });

  test("rejects a direct solve when the environment has not prepared a runtime", async () => {
    const attemptPaths = await paths("unprepared-runtime");
    const commands: Parameters<EnvironmentSession["start"]>[0][] = [];
    const uploads: string[] = [];
    const solver = new SimpleAgentSolver(
      { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      { value: "secret-token", reference: null },
    );
    await expect(solver.solve({ id: "task", prompt: "task" }, remoteSession(commands, uploads, false), {
      key: { runId: "run", unitId: "remote", attemptId: "attempt" },
      paths: attemptPaths,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
    expect(commands).toEqual([]);
    expect(uploads).toEqual([]);
  });

  test("declares packaged Pi assets and npm installation before solving", async () => {
    const solver = new SimpleAgentSolver(
      { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      { value: "secret-token", reference: null },
    );
    const installation = await solver.runtimeInstallation!(new AbortController().signal);
    expect(installation.id).toBe(await loadBuiltinRuntimeDigest());
    expect(installation.files).toEqual([
      { source: resolve("dist/runtimes/pi/runtime-package.json"), target: "package.json" },
      { source: resolve("dist/runtimes/pi/runtime-lock.json"), target: "package-lock.json" },
      { source: resolve("dist/runtimes/pi"), target: "dist/runtimes/pi" },
    ]);
    expect(installation.commands).toEqual([{
      executable: "npm",
      args: ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=verbose", "--logs-dir={root}/.npm-logs", "--logs-max=1"],
    }]);
    expect(installation.probes).toEqual([expect.objectContaining({ executable: "node" })]);
    expect(JSON.stringify(installation.probes)).not.toMatch(/(?:src\/|tsx|ts-node|pnpm)/u);
    expect(JSON.stringify(installation)).not.toContain("secret-token");
    expect(installation.localRoot).toBe(resolve("."));
    const runtimeManifest = JSON.parse(await readFile(resolve("dist/runtimes/pi/runtime-package.json"), "utf8"));
    const runtimeLock = JSON.parse(await readFile(resolve("dist/runtimes/pi/runtime-lock.json"), "utf8"));
    expect(runtimeManifest.dependencies).not.toHaveProperty("agent-bundle-core");
    expect(runtimeLock.packages[""].dependencies).not.toHaveProperty("agent-bundle-core");
    expect(runtimeLock.packages).not.toHaveProperty("node_modules/agent-bundle-core");
  });

  test("keeps usage unknown when the provider does not report token counts", async () => {
    const attemptPaths = await paths("no-usage");
    const workspaceRoot = join(root, "no-usage-workspaces");
    await mkdir(workspaceRoot, { recursive: true });
    const environment = new LocalEnvironment(workspaceRoot);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const solver = new SimpleAgentSolver(model, { value: "key-no-usage", reference: null });
    const signal = new AbortController().signal;
    const context = { key: { runId: "run", unitId: "no-usage", attemptId: "attempt" }, paths: attemptPaths, signal };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    try {
      const result = await prepared.solve({ id: "no-usage", prompt: "complete no-usage" }, context);
      expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null });
      const trajectory = JSON.parse(await readFile(join(attemptPaths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
      expect(trajectory.steps.every(step => !step.metrics)).toBe(true);
    } finally {
      await session.dispose(new AbortController().signal);
    }
  }, 30_000);

  test("cancellation preserves a partial trajectory without an end record", async () => {
    const attemptPaths = await paths("cancel");
    const workspaceRoot = join(root, "cancel-workspaces");
    await mkdir(workspaceRoot, { recursive: true });
    const environment = new LocalEnvironment(workspaceRoot);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const solver = new SimpleAgentSolver(model, { value: "key-cancel", reference: null });
    const controller = new AbortController();
    const context = { key: { runId: "run", unitId: "cancel", attemptId: "attempt" }, paths: attemptPaths, signal: controller.signal };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    const solving = prepared.solve({ id: "cancel", prompt: "complete cancel" }, context);
    void solving.catch(() => {});
    try {
      await waitForText(statePath, "complete cancel");
      controller.abort();
      await expect(solving).rejects.toMatchObject({ name: "AbortError" });
      const trajectoryText = await readFile(join(attemptPaths.execution, "trajectory.json"), "utf8");
      const events = JSON.parse(trajectoryText) as AtifTrajectory;
      expect(events.steps.length).toBeGreaterThan(0);
      expect(events.extra.complete).toBe(false);
      expect(await readFile(join(attemptPaths.execution, "session.jsonl"), "utf8")).toMatch(/"type":"session"/u);
    } finally {
      controller.abort();
      await session.dispose(new AbortController().signal);
      await Promise.allSettled([solving]);
    }
  }, 30_000);

  test("a trajectory write failure is surfaced and cannot look complete", async () => {
    const attemptPaths = await paths("write-failure");
    await mkdir(join(attemptPaths.execution, "trajectory.json"));
    const workspaceRoot = join(root, "failure-workspaces");
    await mkdir(workspaceRoot, { recursive: true });
    const environment = new LocalEnvironment(workspaceRoot);
    const model = { name: "fixture-model", endpoint, provider: null, api: "openai-completions" };
    const solver = new SimpleAgentSolver(model, { value: "key-write", reference: null });
    const signal = new AbortController().signal;
    const context = { key: { runId: "run", unitId: "write", attemptId: "attempt" }, paths: attemptPaths, signal };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    try {
      await expect(prepared.solve({ id: "write", prompt: "complete alpha" }, context)).rejects.toMatchObject({ code: "STORE_WRITE_FAILED" });
      expect((await stat(join(attemptPaths.execution, "trajectory.json"))).isDirectory()).toBe(true);
    } finally {
      await session.dispose(new AbortController().signal);
    }
  }, 30_000);

  test.each(["flush", "usage", "end"] as const)("maps a post-start trajectory %s failure to the stable write code", async failurePoint => {
    const attemptPaths = await paths(`post-start-${failurePoint}-failure`);
    const workdir = join(root, `post-start-${failurePoint}-workspace`);
    await mkdir(workdir, { recursive: true });
    const input = projectRunnerInput({
      key: { runId: "run", unitId: "post-start-write", attemptId: "attempt" },
      input: { id: "post-start-write", prompt: "complete alpha" },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "key-post-start-write", reference: null },
      workdir,
      outputDir: attemptPaths.execution,
    });
    await expect(run(input, {
      createTrajectoryWriter(path, attemptKey) {
        const writer = new TrajectoryWriter(path, attemptKey);
        return {
          append(type, data, durable) {
            if (type === failurePoint) return Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
            return writer.append(type, data, durable);
          },
          flush: () => failurePoint === "flush"
            ? Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
            : writer.flush(),
          close: () => writer.close(),
        };
      },
    })).rejects.toMatchObject({ code: "STORE_WRITE_FAILED" });
    const trajectoryText = await readFile(join(attemptPaths.execution, "trajectory.json"), "utf8");
    const events = JSON.parse(trajectoryText) as AtifTrajectory;
    expect(events.steps.some(step => step.extra?.type === "start")).toBe(true);
    expect(events.extra.complete).toBe(false);
  }, 30_000);
});

describe("simpleagent native resources", () => {
  // The model-server endpoint only exists after beforeAll; build models lazily.
  const piModel = () => ({ name: "fixture-model", endpoint, provider: null, api: "openai-completions" });

  async function stubWindowsShell(): Promise<void> {
    if (process.platform !== "win32") return;
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    // Standalone Node distributions may use npm installed in a different PATH directory.
    const npmDirectory = resolve(dirname(await packageManagerCli("npm")), "../../..");
    vi.stubEnv("PATH", [dirname(process.execPath), npmDirectory, join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";"));
    vi.stubEnv("ARSI_EVALUATOR_BASH_PATH", join(root, "no-git-bash"));
  }

  test("declares resources assets, pip installation and import probes", async () => {
    const solver = new SimpleAgentSolver(piModel(), { value: "key-resources-install", reference: null },
      { path: join(fixtureRoot, "pi-resources") });
    const installation = await solver.runtimeInstallation!(new AbortController().signal);
    expect(installation.files.at(-1)).toMatchObject({ target: "resources" });
    expect(installation.commands).toEqual([
      expect.objectContaining({ executable: "npm" }),
      {
        executable: "python3",
        args: ["-m", "pip", "install", "--no-cache-dir", "--disable-pip-version-check",
          "demo-required==1.0.0", "demo-optional==2.0.0"],
      },
    ]);
    expect(installation.probes).toEqual([
      expect.objectContaining({ executable: "node" }),
      { executable: "python3", args: ["-c", "import demo_required"] },
    ]);
    expect(installation.localRoot).toBeUndefined();
    expect(JSON.stringify(installation)).not.toContain("key-resources-install");
  });

  test("keeps extension tools, skills and instructions when MCP and delegation are disabled", async () => {
    await stubWindowsShell();
    // The fixture lock names packages that do not exist on PyPI; a copy
    // without it keeps the managed runtime install off pip entirely.
    const resourceRoot = join(root, "resources-clean");
    await cp(join(fixtureRoot, "pi-resources"), resourceRoot, { recursive: true });
    await rm(join(resourceRoot, "dependencies.lock"));
    const attemptPaths = await paths("resources-run");
    const workspaceRoot = join(root, "resources-workspaces");
    await mkdir(workspaceRoot, { recursive: true });
    const environment = new LocalEnvironment(workspaceRoot);
    const solver = new SimpleAgentSolver(piModel(), { value: "key-resources", reference: null }, { path: resourceRoot },
      undefined, { mcp: "disabled", subagent: "disabled" });
    const signal = new AbortController().signal;
    const context = { key: { runId: "run", unitId: "resources", attemptId: "attempt" }, paths: attemptPaths, signal };
    const { session, prepared } = await prepareSimpleAgent(environment, solver, attemptPaths, context);
    try {
      const result = await prepared.solve({ id: "resources", prompt: "complete alpha" }, context);
      expect(result.finalText).toBe("Answer: alpha");
      const requests = (await readFile(statePath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
        .filter(request => request.authorization === "Bearer key-resources");
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        const tools = request.body.tools.map((tool: { function: { name: string } }) => tool.function.name);
        expect(tools).toContain("demo_extension_echo");
        const system = request.body.messages
          .filter((message: { role: string }) => message.role === "system")
          .map((message: { content: unknown }) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
          .join("\n");
        expect(system).toContain("DEMO_EXTENSION_INSTRUCTIONS");
        expect(system).toContain("demo-skill");
      }
      const marker = await readFile(join(session.workdir, "marker.txt"), "utf8");
      expect(marker).toBe("alpha");
    } finally {
      await session.dispose(new AbortController().signal);
    }
  }, 240_000);

  test("SimpleAgent prepares and runs with only settings after resource deactivation", async () => {
    const id = "settings-only";
    const attempt = await paths(id);
    const workspace = join(root, id);
    await mkdir(workspace, { recursive: true });
    const solver = new SimpleAgentSolver(piModel(), { value: id, reference: null }, { settings: { defaultTools: ["read"] } });
    const signal = new AbortController().signal;
    const context = { key: { runId: "run", unitId: id, attemptId: "attempt" }, paths: attempt, signal };
    const { session, prepared } = await prepareSimpleAgent(new LocalEnvironment(workspace), solver, attempt, context);
    try {
      await prepared.solve({ id, prompt: "complete alpha" }, context);
      const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        .filter(request => request.authorization === "Bearer " + id);
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests)
        expect(request.body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(["read"]);
    } finally {
      await session.dispose(signal);
      await solver.dispose();
    }
  }, 240_000);

  test("computes target POSIX extension paths for a non-local session", async () => {
    const commands: Parameters<EnvironmentSession["start"]>[0][] = [];
    const uploads: string[] = [];
    const solver = new SimpleAgentSolver(piModel(), { value: "key-resources-remote", reference: null },
      { path: join(fixtureRoot, "pi-resources") }, { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300 });
    await expect(solver.solve({ id: "task", prompt: "task" }, remoteSession(commands, uploads), {
      key: { runId: "run", unitId: "remote-resources", attemptId: "attempt" },
      paths: await paths("remote-resources"),
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ finalText: "done" });
    expect(commands).toHaveLength(1);
    const stdin = parseRunnerInput(JSON.parse((commands[0]?.input ?? Buffer.alloc(0)).toString("utf8")));
    expect(uploads).toEqual([expect.stringMatching(/^\/opt\/evaluator-agent\/state\/candidate-[a-f0-9-]{36}$/u)]);
    expect(stdin.piResourcesDir).toBe(uploads[0]);
    expect(stdin.extensions).toEqual([uploads[0] + "/extensions/demo/extension.js"]);
    expect(stdin.toolPolicy).toEqual({ shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300 });
    await solver.dispose();
  });

  test("a second Pi attempt cannot discover the first attempt's generated Skill", async () => {
    await stubWindowsShell();
    const installation = await mkdtemp(join(root, "pi-reuse-"));
    const resources = join(installation, "resources");
    await mkdir(resources);
    await writeFile(join(resources, "settings.json"), '{"defaultTools":["read"]}');
    const candidate = await inspectPi(resources);
    const session = fakeSession(installation, "");
    session.runtime = { ...session.runtime!, stateRoot: join(installation, "state") };
    session.start = async command => {
      const stdout = execFileSync(process.execPath,
        [resolve("src/runtimes/pi/assets/install.mjs"), ...command.args.slice(1)], { encoding: "utf8" });
      return fakeSession(installation, stdout).start(command, signal);
    };
    const signal = AbortSignal.timeout(25_000);
    const prepare = async (id: string) => {
      const attempt = await paths(id);
      const key = { runId: "run", unitId: id, attemptId: "one" };
      const handle = await preparePi({ path: resources, harnessVersion: undefined, piArtifactDigest: undefined,
        options: {}, model: piModel(), auth: { value: id, reference: null } }, session, { key, paths: attempt, signal }, candidate);
      const { home } = JSON.parse(await readFile(join(attempt.execution, "installation.json"), "utf8"));
      return { handle, attempt, key, home };
    };
    const first = await prepare("first-pi");
    try {
      const stale = join(first.home, "agent/skills/stale");
      await mkdir(stale, { recursive: true });
      await writeFile(join(stale, "SKILL.md"), "---\nname: stale\ndescription: UNDECLARED_MARKER\n---\nRead me.");
      const next = await prepare("second-pi");
      try {
        expect(next.home).not.toBe(first.home);
        await run(projectRunnerInput({ key: next.key, input: { id: "second-pi", prompt: "complete alpha" },
          model: piModel(), auth: { value: "second-pi", reference: null }, workdir: root,
          outputDir: next.attempt.execution, piConfigDir: join(next.home, "agent") }));
        const requests = (await readFile(statePath, "utf8")).split("\n").filter(line => line.includes("Bearer second-pi"));
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.join("")).not.toContain("UNDECLARED_MARKER");
      } finally { await next.handle.dispose?.(signal); }
    } finally { await first.handle.dispose?.(signal); }
    await expect(stat(first.home)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  for (const kind of ["pi", "simpleagent"]) {
    test.each([
      { names: ["read"], expected: ["read"] },
      { names: [], expected: [] },
      { names: ["-bash"], expected: ["edit", "read", "write"] },
      { names: ["read", "bash"], expected: [], disabled: true },
    ])(kind + " honors native defaultTools $names in the model request", async ({ names, expected, disabled }) => {
      const id = kind + "-tools-" + (names.join("-") || "empty");
      const dir = await mkdtemp(join(root, id));
      await writeFile(join(dir, "AGENTS.md"), "");
      await writeFile(join(dir, "settings.json"), JSON.stringify({ extensions: [], defaultTools: names }));
      const attempt = await paths(id);
      const result = await run(projectRunnerInput({
        key: { runId: "run", unitId: id, attemptId: "attempt" },
        input: { id, prompt: "complete alpha" }, model: piModel(), auth: { value: id, reference: null },
        workdir: root, outputDir: attempt.execution,
        ...(kind === "pi" ? { piConfigDir: dir } : { piResourcesDir: dir }),
        ...(disabled ? { toolAccess: { tools: "none" as const } } : {}),
      }));
      expect(result.finalText).toBe("Answer: alpha");
      const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        .filter(request => request.authorization === "Bearer " + id);
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests)
        expect((request.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name).sort()).toEqual(expected);
    }, 30_000);
  }

  test("loads an isolated native Harness Pi config directory without ambient discovery", async () => {
    await stubWindowsShell();
    const attemptPaths = await paths("native-pi-config");
    const agentDir = join(root, "native-pi-home");
    const extension = join(agentDir, "extensions", "demo");
    await mkdir(join(agentDir, "skills"), { recursive: true });
    await cp(join(fixtureRoot, "pi-resources", "extensions", "demo"), extension, { recursive: true });
    await writeFile(join(agentDir, "AGENTS.md"), "NATIVE_PI_INSTRUCTIONS\n", "utf8");
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension], skills: ["skills"] }), "utf8");
    const input = projectRunnerInput({
      key: { runId: "run", unitId: "native-pi", attemptId: "attempt" },
      input: { id: "native-pi", prompt: "complete alpha" },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "key-native-pi", reference: null },
      workdir: root,
      outputDir: attemptPaths.execution,
      piConfigDir: agentDir,
      piSettings: { version: 1, office: { enabled: true, readOnly: false } },
    });
    const result = await run(input);
    expect(result.finalText).toBe("Answer: alpha");
    const persisted = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(persisted).toMatchObject({ version: 1, office: { enabled: true, readOnly: false } });
    expect(persisted.extensions).toEqual([extension]);
    const requests = (await readFile(statePath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
      .filter(request => request.authorization === "Bearer key-native-pi");
    expect(requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(requests)).toContain("NATIVE_PI_INSTRUCTIONS");
    expect(JSON.stringify(requests)).toContain("demo_extension_echo");
  }, 30_000);

  test.each([
    { mode: "pi", configured: undefined, expected: "high" },
    { mode: "simpleagent", configured: undefined, expected: "high" },
    { mode: "pi", configured: "low", expected: "low" },
    { mode: "simpleagent", configured: "low", expected: "low" },
  ] as const)("uses $mode native thinking level unless service sets $configured", async ({ mode, configured, expected }) => {
    await stubWindowsShell();
    const id = `settings-${mode}-${expected}`;
    const agentDir = await mkdtemp(join(root, "settings-"));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [], defaultThinkingLevel: "high" }));
    await writeFile(join(agentDir, "AGENTS.md"), "DISPATCH_INSTRUCTIONS");
    const input = projectRunnerInput({
      key: { runId: "run", unitId: id, attemptId: "attempt" },
      input: { id, prompt: "complete alpha" },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions",
        ...(configured === undefined ? {} : { reasoningEffort: configured }) },
      auth: { value: id, reference: null },
      workdir: root,
      outputDir: (await paths(id)).execution,
      ...(mode === "pi" ? { piConfigDir: agentDir } : { piResourcesDir: agentDir }),
    });
    await run(input);
    const requests = (await readFile(statePath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
      .filter(request => request.authorization === "Bearer " + id);
    expect(requests[0]?.body.reasoning_effort).toBe(expected);
    expect(JSON.stringify(requests[0]?.body.messages)).toContain("DISPATCH_INSTRUCTIONS");
    expect(input.model.reasoningEffort).toBe(configured);
  }, 30_000);

  test.each([
    { name: "webfetch", policy: "enabled", expected: "web_fetch" },
    { name: "extension_fetch", policy: "enabled", expected: "web_fetch" },
    { name: "web_fetch", policy: undefined, expected: "web_fetch" },
    { name: "web_fetch", policy: "enabled", expected: "web_fetch" },
    { name: undefined, policy: "enabled", expected: "web_fetch" },
    { name: "webfetch", policy: "disabled", expected: undefined },
    { name: undefined, policy: undefined, expected: undefined },
  ] as const)("Pi web fetch selects $expected when $name is registered and policy is $policy", async ({ name, policy, expected }) => {
    await stubWindowsShell();
    const label = `resources-fetch-${name}-${policy}`;
    const attemptPaths = await paths(label);
    const agentDir = await mkdtemp(join(root, "pi-web-"));
    const extension = join(agentDir, "web-test.mjs");
    await writeFile(join(agentDir, "AGENTS.md"), "Test instructions\n");
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension] }));
    await writeFile(extension, name === undefined ? "export default () => {};" : `
      export default pi => pi.on("before_agent_start", () => {
        pi.registerTool({
          name: ${JSON.stringify(name)},
          label: "Extension fetch",
          description: "Extension-provided fetch tool.",
          parameters: { type: "object" },
          execute: async () => ({ content: [{ type: "text", text: "Extension result" }] }),
        });
      });
    `);
    const input = projectRunnerInput({ key: { runId: "run", unitId: label, attemptId: "one" },
      input: { id: label, prompt: "complete alpha" },
      toolAccess: { webSearch: "disabled", mcp: "disabled", ...(policy === undefined ? {} : { webFetch: policy }),
        ...(name === "extension_fetch" ? { webFetchTools: [name] } : {}) },
      ...(policy === "enabled" ? { supplementaryFetch: {} } : {}),
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: `key-${label}`, reference: null }, workdir: root, outputDir: attemptPaths.execution, piConfigDir: agentDir });
    expect((await run(input)).finalText).toBe("Answer: alpha");
    const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
      .filter(request => request.authorization === `Bearer key-${label}`);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      const tools = request.body.tools.map((tool: { function: { name: string; description: string } }) => tool.function);
      expect(tools.find((tool: { name: string }) => tool.name === "web_search")).toBeUndefined();
      const fetchTools = tools.filter((tool: { name: string }) => ["webfetch", "extension_fetch", "web_fetch"].includes(tool.name));
      expect(fetchTools.map((tool: { name: string }) => tool.name)).toEqual(expected === undefined ? [] : [expected]);
      if (expected === "web_fetch") expect(fetchTools[0]?.description).toBe(policy === "enabled"
        ? "Read the body of a public web page by URL."
        : "Extension-provided fetch tool.");
    }
  }, 30_000);

  test.each(["task", "directory"])("tools: none keeps an SSE MCP alias callable from %s and closes the connection", async origin => {
    await stubWindowsShell();
    const mcp = await taskMcpServer();
    const attemptPaths = await paths(origin + "-mcp");
    const resource = { name: "task", transport: "sse" as const, url: mcp.url };
    const key = "key-" + origin + "-mcp";
    try {
      const dir = await mkdtemp(join(root, "pi-mcp-"));
      if (origin === "directory") {
        await mkdir(join(dir, "mcp"));
        await writeFile(join(dir, "mcp/task.json"), JSON.stringify(resource));
      }
      const input = projectRunnerInput({ key: { runId: "run", unitId: "mcp", attemptId: "one" },
        ...(origin === "directory" ? { piResourcesDir: dir } : {}),
        input: { id: "mcp", prompt: "call the task MCP", ...(origin === "task" ? { mcpServers: [resource] } : {}) },
        toolAccess: { tools: "none", webSearchTools: ["mcp__task__echo"] },
        model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
        auth: { value: key, reference: null }, workdir: root, outputDir: attemptPaths.execution });
      expect((await run(input)).finalText).toBe("Answer: alpha");
      const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(request => request.authorization === "Bearer " + key);
      expect(requests[0].body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain("mcp__task__echo");
      expect(requests[1].body.messages).toContainEqual(expect.objectContaining({ role: "tool", content: expect.stringContaining("task-mcp-called") }));
      expect(mcp.activeConnections()).toBe(0);
    } finally { await mcp.close(); }
  }, 40_000);

  test.skipIf(process.platform === "win32")("task skills load from explicit paths without ambient discovery", async () => {
    const attemptPaths = await paths("task-skills");
    const skills = join(root, "task-skills");
    await mkdir(join(skills, "example"), { recursive: true });
    await writeFile(join(skills, "example/SKILL.md"), "---\nname: task-example\ndescription: TASK_SKILL_DESCRIPTION\n---\nUse this public task skill.\n");
    const input = projectRunnerInput({ key: { runId: "run", unitId: "skills", attemptId: "one" },
      input: { id: "skills", prompt: "complete alpha", skillsDirectories: [skills] },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "key-task-skills", reference: null }, workdir: root, outputDir: attemptPaths.execution });
    expect((await run(input)).finalText).toBe("Answer: alpha");
    const requests = (await readFile(statePath, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(request => request.authorization === "Bearer key-task-skills");
    expect(JSON.stringify(requests)).toContain("TASK_SKILL_DESCRIPTION");
  }, 30_000);

  test("fails loudly when an extension entry cannot be loaded", async () => {
    await stubWindowsShell();
    const attemptPaths = await paths("resources-load-failed");
    const input = projectRunnerInput({
      key: { runId: "run", unitId: "resources-load", attemptId: "attempt" },
      input: { id: "resources-load", prompt: "complete alpha" },
      model: { name: "fixture-model", endpoint, provider: null, api: "openai-completions" },
      auth: { value: "key-resources-load", reference: null },
      workdir: root,
      outputDir: attemptPaths.execution,
      extensions: [join(root, "missing-extension.js")],
    });
    await expect(run(input)).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
  }, 30_000);
});
