import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import type { AttemptContext, ProcessHandle } from "../../src/index.js";
import type { AtifTrajectory } from "../../src/core/artifacts/atif.js";
import { consumeDsh } from "../../src/runtimes/dsh/protocol.js";
import { consumeHermes } from "../../src/runtimes/hermes/protocol.js";

const exec = promisify(execFile);
const python = process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");
const roots: string[] = [];
async function context(): Promise<AttemptContext> {
  const root = await mkdtemp(join(tmpdir(), "harness-output-"));
  roots.push(root);
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  await Promise.all(Object.values(paths).map(path => mkdir(path, { recursive: true })));
  return { key: { runId: "r", unitId: "t", attemptId: "a" }, paths, signal: AbortSignal.timeout(10_000) };
}
function handle(stdout: string, code: number): ProcessHandle {
  return { stdout: (async function* () { yield Buffer.from(stdout); })(), stderr: (async function* () {})(),
    done: Promise.resolve({ code, signal: null }), async stop() {} };
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

test.each(["length", "max_tokens", "empty", "stop"])("DeepAgents runner preserves %s terminal output", async reason => {
  const value = await context();
  await mkdir(join(value.paths.root, "helpers"));
  await writeFile(join(value.paths.root, "helpers", "__init__.py"), "from types import SimpleNamespace\n");
  await writeFile(join(value.paths.root, "agent.py"), `
from helpers import SimpleNamespace
def build_agent_for_run(*, policy, mcp_servers, skills_directories, tools, middleware):
    message = SimpleNamespace(type="ai", content=${reason === "empty" ? '""' : '"partial"'}, tool_calls=[],
        usage_metadata={"input_tokens": 3, "output_tokens": 8},
        response_metadata={"finish_reason": "${reason === "empty" ? "length" : reason}"})
    return SimpleNamespace(invoke=lambda state: {"messages": [message]})
`);
  // The real runner owns stdin; use a small Python launcher to supply it.
  const { stdout } = await exec(python, ["-c", "import io,json,runpy,sys;sys.stdin=io.StringIO(json.dumps(dict(prompt='task',media=[])));sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')",
    resolve("src/runtimes/deepagents/assets/runner.py"), "--graph-dir", value.paths.root, "--factory-module", "agent.py"],
  { cwd: value.paths.root, signal: value.signal, encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "", PYTHONPYCACHEPREFIX: "" } });
  expect(await readdir(value.paths.root)).not.toContain("__pycache__");
  expect(await readdir(join(value.paths.root, "helpers"))).toEqual(["__init__.py"]);
  const warnings: unknown[] = [];
  const result = await consumeDsh(handle(stdout, 0), { ...value, warning: warning => warnings.push(warning) }, "", undefined, "DEEPAGENTS");
  expect(result.finalText).toBe(reason === "empty" ? "" : "partial");
  expect(warnings).toHaveLength(reason === "stop" ? 0 : 1);
  expect(stdout).toContain(`"kind": "${reason === "stop" ? "completed" : "max-tokens"}"`);
});

test("DeepAgents delivers the final answer after replaying 36 MiB of live tool results", async () => {
  const value = await context();
  await writeFile(join(value.paths.root, "agent.py"), `
from types import SimpleNamespace

def build_agent_for_run(*, policy, mcp_servers, skills_directories, tools, middleware):
    recorder = middleware[0]
    calls = [{"id": str(i), "name": "read", "args": {}} for i in range(6)]
    output = "x" * (6 * 1024 * 1024)

    def invoke(state):
        messages = [SimpleNamespace(type="ai", content="", tool_calls=calls)]
        for call in calls:
            result = SimpleNamespace(type="tool", tool_call_id=call["id"], content=output)
            recorder.wrap_tool_call(SimpleNamespace(tool_call=call), lambda request: result)
            if call["id"] == "5":
                result = SimpleNamespace(type="tool", tool_call_id=call["id"], content="model-visible preview")
            messages.append(result)
        messages.append(SimpleNamespace(type="ai", content="complete", tool_calls=[]))
        return {"messages": messages}
    return SimpleNamespace(invoke=invoke)
`);
  const child = spawn(python, [resolve("src/runtimes/deepagents/assets/runner.py"),
    "--graph-dir", value.paths.root, "--factory-module", "agent.py"], { cwd: value.paths.root, stdio: ["pipe", "pipe", "pipe"] });
  const processHandle: ProcessHandle = {
    stdout: child.stdout,
    stderr: child.stderr,
    done: new Promise((done, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => done({ code, signal }));
    }),
    async stop() { child.kill(); },
  };
  child.stdin.end(JSON.stringify({ prompt: "task" }));
  try {
    const result = await consumeDsh(processHandle, { ...value, signal: AbortSignal.timeout(60_000) }, "", undefined, "DEEPAGENTS");
    expect(result.finalText).toBe("complete");
    const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
    const observations = trajectory.steps.flatMap(step => step.observation?.results ?? []);
    expect(observations).toHaveLength(6);
    expect(observations[0]?.content).toHaveLength(6 * 1024 * 1024);
    expect(observations[5]).toMatchObject({ content: "model-visible preview", extra: { timing_source: "runtime" } });
  } finally {
    await processHandle.stop(0);
    await processHandle.done;
  }
}, 65_000);

test.each(["length", "empty", "network", "no-reason", "auth", "cancelled", "context", "retry", "later-error", "report-error"])(
  "Hermes output capture preserves %s outcome", async scenario => {
    const value = await context();
    const report = join(value.paths.execution, "usage.json");
    const { stdout } = await exec(python, [resolve("tests/fixtures/hermes-output-capture.py"),
      resolve("src/runtimes/hermes/assets/runner.py"), report, scenario],
    { signal: value.signal, env: { ...process.env, ARSI_EVALUATOR_API_KEY: "secret" } });
    const warnings: unknown[] = [];
    const consuming = consumeHermes(handle("native diagnostic text", 2), { ...value, warning: warning => warnings.push(warning) }, "secret", report);
    if (scenario === "length" || scenario === "empty") {
      expect(JSON.parse(stdout)).toHaveProperty("evaluator_output.finishReason", "length");
      expect(stdout).not.toContain("secret");
      expect((await consuming).finalText).toBe(scenario === "empty" ? "" : "partial [redacted]");
      expect(warnings).toEqual([expect.objectContaining({ code: "SOLVER_OUTPUT_LIMIT" })]);
      expect(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")).toContain('"status":"completed"');
    } else {
      expect(JSON.parse(stdout)).not.toHaveProperty("evaluator_output");
      await expect(consuming).rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
    }
  },
);

test.each(["relay", "direct", "media", "unavailable", "cancel"])(
  "Hermes gateway one-shot preserves the selected session and releases its owner (%s)", async scenario => {
    const value = await context();
    const report = join(value.paths.execution, "usage.json");
    const { stdout, stderr } = await exec(python, [resolve("tests/fixtures/hermes-gateway-runner.py"),
      resolve("src/runtimes/hermes/assets/runner.py"), report, scenario], { signal: value.signal });
    if (scenario === "cancel") {
      expect(stdout.trim()).toBe("cancelled");
      return;
    }
    const raw = await readFile(report, "utf8");
    expect(raw + stderr + stdout).not.toMatch(/provider-secret|private store/u);
    if (scenario !== "direct") expect(raw).not.toContain("relay-secret");
    if (scenario === "unavailable") {
      expect(stderr).toContain("transcript unavailable");
      expect(JSON.parse(raw)).not.toHaveProperty("evaluator_messages");
    } else {
      expect(JSON.parse(raw).evaluator_messages).toHaveLength(3);
      expect(raw).not.toContain("unused");
    }
    const result = await consumeHermes(handle(stdout, 0), value, "provider-secret", report,
      undefined, { harness: "hermes" }, undefined, "live");
    expect(result.finalText).toMatch(/^answer\r?\n$/u);
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
    const trajectory = JSON.parse(await readFile(join(value.paths.execution, "trajectory.json"), "utf8")) as AtifTrajectory;
    if (scenario === "media") {
      const answers = trajectory.steps.filter(step => step.source === "agent" && step.message);
      expect(answers.map(step => step.message)).toEqual(["answer"]);
      expect(trajectory.extra.final_text).toBe(result.finalText);
      expect(JSON.parse(raw).evaluator_messages.at(-1).content).toBe("answer");
    }
    expect(trajectory.steps.flatMap(step => step.tool_calls ?? [])).toHaveLength(1);
    expect(trajectory.steps.flatMap(step => step.observation?.results ?? [])).toHaveLength(1);
  },
);
