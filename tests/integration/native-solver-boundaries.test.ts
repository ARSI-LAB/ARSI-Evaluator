import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import type { CommandSpec, EnvironmentSession } from "../../src/core/contracts/environment.js";
import { normalizeCapabilities } from "../../src/domains/harness/solvers/capabilities.js";
import { CodexSolver, parseCodexConfig } from "../../src/domains/harness/solvers/codex.js";
import { readSkillSnapshot, validateSnapshot } from "../../src/domains/harness/solvers/resources.js";
import { codexRuntimeInstallation } from "../../src/runtimes/codex/runtime.js";

const run = promisify(execFile);

test.for([
  { capabilities: { tools: "none" }, name: "read_file", error: "non-MCP tool" },
  { capabilities: { subagent: "disabled" }, name: "task", error: "subagent disabled" },
])("the DeepAgents runner rejects a forbidden $name call before dispatch", { timeout: 15000 }, async ({ capabilities, name, error }, {
  onTestFinished,
}) => {
  const config = { capabilities };
  normalizeCapabilities("deepagents", config);
  const root = await mkdtemp(join(tmpdir(), "deepagents-tool-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "agent.py"), `
from types import SimpleNamespace
def build_agent_for_run(*, middleware, **kwargs):
    def dispatch(request):
        raise AssertionError("forbidden call dispatched")
    def invoke(state):
        request = SimpleNamespace(tool_call={"name": "${name}", "id": "case"})
        middleware[0].wrap_tool_call(request, dispatch)
    return SimpleNamespace(invoke=invoke)
`);
  const proc = run(process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3"), [
    "-I", "-B", resolve("src/runtimes/deepagents/assets/runner.py"), "--graph-dir", root, "--factory-module", "agent.py",
  ], { cwd: root, timeout: 10000, windowsHide: true });
  proc.child.stdin!.end(JSON.stringify({ prompt: "go", toolPolicy: config }));
  await expect(proc).rejects.toMatchObject({ stdout: expect.stringContaining(error) });
});

test.skipIf(!process.env.EVALUATOR_DEEPAGENTS_TEST_PYTHON)(
  "the shipped DeepAgents graph controls actual parent and delegate requests",
  async () => {
    await run(process.env.EVALUATOR_DEEPAGENTS_TEST_PYTHON!, [
      "-I", "-B", resolve("tests/fixtures/deepagents-policy.py"),
    ], { timeout: 120_000 });
  }, 125_000,
);

const cli = process.env.EVALUATOR_CODEX_TEST_CLI;
const skill = (name: string) => "---\nname: " + name + "\ndescription: test " + name + "\n---\nReply ok.\n";
async function file(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

// Use only synthetic credentials. Native auth is redirected to the same loopback
// service as the API route, and no host login or model endpoint is inherited.
test.skipIf(!cli)("real Codex exec honors plugin selection and excludes unselected skills", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "codex-boundaries-"));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, "work");
  const resources = join(root, "resources");
  const installation = await codexRuntimeInstallation(new AbortController().signal);
  for (const { source, target } of installation.launcherFiles ?? []) {
    await mkdir(dirname(join(root, target)), { recursive: true });
    await copyFile(source, join(root, target));
  }
  await file(join(root, "selected-cli.json"), JSON.stringify({ entry: resolve(cli!), local: true, native: true }));
  await mkdir(join(root, ".git"));
  await file(join(root, ".agents/skills/outside/SKILL.md"), skill("outside"));
  await file(join(root, ".agents/skills/broken/SKILL.md"), "---\nname: broken\n---\nOUTSIDE_BROKEN");
  await file(join(cwd, ".agents/skills/workspace/SKILL.md"), skill("workspace"));
  await file(join(root, "task/benchmark/SKILL.md"), skill("benchmark"));
  await file(join(resources, "skills/standalone/SKILL.md"), skill("standalone"));
  await file(join(resources, "plugins/sample/.codex-plugin/plugin.json"), JSON.stringify({
    name: "sample", description: "test", version: "1.0.0", skills: "./skills/",
  }));
  await file(join(resources, "plugins/sample/skills/demo/SKILL.md"), skill("demo"));

  let request = "";
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/responses")) {
      res.writeHead(404).end();
      return;
    }
    for await (const chunk of req) request += chunk;
    const message = { type: "message", id: "msg_1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "ok", annotations: [] }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [message],
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } },
    ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No loopback port");
  const endpoint = "http://127.0.0.1:" + address.port + "/v1";
  const model = { name: "gpt-5.4", provider: null, api: "openai-responses", endpoint };
  const key = "synthetic-codex-key";
  for (const [native, enabled] of [[false, true], [true, true], [false, false], [true, false]] as const) {
    request = "";
    const out = join(root, "run-" + native + "-" + enabled);
    await mkdir(out);
    await file(join(resources, "native/config.toml"), '[plugins."sample@local"]\nenabled = ' + enabled);
    const snapshot = await readSkillSnapshot(resources);
    const config = { capabilities: { mcp: "disabled", webSearch: "disabled" } };
    normalizeCapabilities("codex", config);
    const policy = parseCodexConfig(config);
    validateSnapshot(snapshot, "codex", policy);
    const solver = new CodexSolver(native ? {
      model: { ...model, endpoint: null, nativeAuth: { mode: "native" } },
      native: { source: "managed", acquire: async () => ({
        files: { "auth.json": JSON.stringify({ OPENAI_API_KEY: key }) }, secrets: [key], release: async () => {},
      }) },
    } : { model, auth: { value: key, reference: null } }, policy, undefined, snapshot);
    const session = {
      workdir: cwd, executionOutputDir: out, runtime: { persistent: true, stateRoot: root, root },
      async start(command: CommandSpec) {
        expect(command.args).not.toContain("--ignore-user-config");
        if (native) command.args.splice(-1, 0, "-c", "openai_base_url=" + JSON.stringify(endpoint));
        const proc = run(command.executable, command.args, {
          cwd, timeout: 45_000, windowsHide: true,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_PROXY: "127.0.0.1",
            HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
        });
        proc.child.stdin!.end(command.input);
        const { stdout } = await proc;
        return { stdout: [Buffer.from(stdout)], stderr: [], done: Promise.resolve({ code: 0, signal: null }), stop: async () => {} };
      },
    } as unknown as EnvironmentSession;
    const answer = await solver.solve({ id: "test", prompt: "hello", skillsDirectories: [join(root, "task")] }, session, {
      key: { runId: "test", unitId: "test", attemptId: "attempt" }, signal: new AbortController().signal,
      paths: { root: out, execution: out, validation: out, products: out },
    });
    expect(answer.finalText).toBe("ok");
    expect(request).not.toContain("OUTSIDE_BROKEN");
    expect(request.includes("sample:demo")).toBe(enabled);
    const evidence = JSON.parse(await readFile(join(out, "solver-skills.json"), "utf8"));
    expect(evidence).toMatchObject({ plugin: Number(enabled), selected: 1, task: 1, workspace: 1 });
    expect(Object.values(evidence).every(n => typeof n === "number")).toBe(true);
    const paths = request.replaceAll(/\\+/gu, "/");
    for (const name of ["standalone", "workspace", "benchmark"]) expect(paths.includes("/" + name + "/SKILL.md"), name).toBe(true);
    expect(paths.includes("/outside/SKILL.md")).toBe(false);
  }
}, 200_000);
