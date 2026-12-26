import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import type { AttemptContext, ProcessHandle } from "../../../src/index.js";
import type { AtifTrajectory } from "../../../src/core/artifacts/atif.js";
import { consumeDsh } from "../../../src/runtimes/dsh/protocol.js";
import { consumeHermes } from "../../../src/runtimes/hermes/protocol.js";
import { handleDoc } from "../collector/ingest.js";
import { RT, State, type Cfg } from "../collector/runtime.js";
import { TraceStore } from "../collector/trace-store.js";
import { TrajectoryTailer } from "../tail.js";

const python = process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");

test.skipIf(process.platform === "win32")("live polling rejects symlinks, coalesces warnings and recovers after replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "tail-"));
  const path = join(root, "trajectory.json");
  const target = join(root, "other.json");
  const next = join(root, "next");
  const send = vi.fn(async (_lines: string[]) => {});
  const warn = vi.fn();
  const tail = new TrajectoryTailer(path, send, warn, 10);
  try {
    await writeFile(target, '{"private":true}');
    await symlink(target, path);
    tail.start();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(warn).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    // Use the same atomic publication as the runtime. Never expose a partial JSON file.
    await writeFile(next, '{"public":true}', { mode: 0o600 });
    await rename(next, path);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(['{"public":true}']));
    await symlink(target, next);
    await rename(next, path);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await tail.stop();
    await rm(root, { recursive: true, force: true });
  }
});

const composition = `
import asyncio
from pathlib import Path
from types import SimpleNamespace

async def wait_for(name):
    while not Path(name).exists():
        await asyncio.sleep(0.02)

def build_agent_for_run(*, policy, mcp_servers, skills_directories, tools, middleware):
    recorder = middleware[0]
    call = {"id": "call-1", "name": "read", "args": {}}
    tool_message = SimpleNamespace(type="tool", tool_call_id=call["id"], content="read completed")
    request = SimpleNamespace(tool_call=call)

    async def tool(req):
        await wait_for("release")
        return SimpleNamespace(update=[("messages", [tool_message])])

    final = SimpleNamespace(type="ai", id="final", content="done", tool_calls=[])

    async def model(req):
        return SimpleNamespace(result=[final])

    async def invoke(state):
        await recorder.awrap_tool_call(request, tool)
        await recorder.awrap_model_call(SimpleNamespace(), model)
        await wait_for("finish")
        message = SimpleNamespace(type="ai", content="", tool_calls=[call])
        return {"messages": [message, tool_message, final]}

    return SimpleNamespace(ainvoke=invoke)
`;

test.each(["hermes", "deepagents"])("%s reaches the Collector before the runner exits", async harness => {
  const root = await mkdtemp(join(tmpdir(), "tracer-live-harness-"));
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  await mkdir(paths.execution);
  const signal = AbortSignal.timeout(12_000);
  const key = { runId: "run", unitId: harness, attemptId: "attempt" };
  const context: AttemptContext = { key, paths, signal, prompt: "task" };
  const usage = join(paths.execution, "usage.json");
  const release = join(root, "release");
  const finish = join(root, "finish");
  const id = "fixture-events";
  const isHermes = harness === "hermes";
  if (!isHermes) await writeFile(join(root, "agent.py"), composition);
  const args = isHermes
    ? [resolve("tests/fixtures/hermes-live-runner.py"), resolve("src/runtimes/hermes/assets/runner.py"), usage, release, finish]
    : [resolve("src/runtimes/deepagents/assets/runner.py"), "--graph-dir", root, "--factory-module", "agent.py"];
  const child = spawn(python, args, { cwd: root, env: { ...process.env, EVALUATOR_HERMES_LIVE_EVENT_ID: id }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(JSON.stringify({ prompt: "task" }));
  const handle: ProcessHandle = {
    stdout: child.stdout,
    stderr: child.stderr,
    done: new Promise((done, fail) => {
      child.once("error", fail);
      child.once("close", (code, exitSignal) => done({ code, signal: exitSignal }));
    }),
    async stop() { child.kill(); },
  };
  const cfg: Cfg = { host: "localhost", port: 0, view: "", token: "", maxQueue: 2, maxBody: 65536, workers: 1,
    sampleRate: 1, maxBatches: 8, maxSeen: 8, subQueue: 2, db: ":memory:", spool: root,
    shutdownTimeout: 0, replayMax: 10, retentionDays: 0, retentionInterval: 1 };
  const store = new TraceStore(":memory:");
  RT.start(cfg, new State(cfg), store);
  const warnings: string[] = [];
  const tail = new TrajectoryTailer(join(paths.execution, "trajectory.json"), async lines => {
    for (const line of lines) await handleDoc(null, JSON.parse(line));
  }, message => warnings.push(message), 50);
  tail.start();
  const result = isHermes ? consumeHermes(handle, context, "fixture-credential", usage, undefined, undefined, undefined, id)
    : consumeDsh(handle, context, "", undefined, "DEEPAGENTS");
  void result.catch(() => {});
  const observed = () => store.listTraces(key.runId, key.attemptId)[0]?.payload as AtifTrajectory | undefined;
  try {
    await vi.waitFor(() => {
      expect(observed()?.extra.complete).toBe(false);
      expect(observed()?.steps.some(step => step.tool_calls?.some(call => call.tool_call_id === "call-1"))).toBe(true);
    }, { timeout: 5_000 });
    expect(child.exitCode).toBeNull();
    await writeFile(release, "");
    await vi.waitFor(() => {
      expect(observed()?.steps.some(step => step.observation?.results.some(item => item.source_call_id === "call-1"))).toBe(true);
      if (!isHermes) expect(observed()?.steps.some(step => step.message === "done")).toBe(true);
    }, { timeout: 5_000 });
    expect(child.exitCode).toBeNull();
    const live = observed();
    expect(live?.extra.complete).toBe(false);
    const times = (live?.extra.native_events ?? []).flatMap(item => item && typeof item === "object" && !Array.isArray(item) &&
      (item.event === "tool_call" || item.event === "tool_result") && typeof item.at === "string" ? [item.at] : []);
    expect(times).toHaveLength(2);
    const observation = live?.steps.flatMap(step => step.observation?.results ?? []).find(item => item.source_call_id === "call-1");
    expect(observation?.content).toBe("read completed");
    expect(observation?.extra).toMatchObject({ started_at: times[0], ended_at: times[1], timing_source: "runtime" });
    expect(times.every(at => Number.isFinite(Date.parse(at)))).toBe(true);
    await writeFile(finish, "");
    expect((await result).finalText.trim()).toBe("done");
    // This standalone tailer has no store to replay the committed document.
    await vi.waitFor(() => expect(observed()?.extra.complete).toBe(true));
    await tail.stop();
    expect(observed()?.steps.flatMap(step => step.tool_calls ?? [])).toHaveLength(1);
    expect(observed()?.steps.flatMap(step => step.observation?.results ?? [])).toEqual([
      { ...observation, content: isHermes ? "read completed\nAGENTS.md: Use the local [redacted] instructions" : "read completed" },
    ]);
    expect(observed()?.steps.filter(step => step.message === "done")).toHaveLength(1);
    expect(warnings).toEqual([]);
  } finally {
    await handle.stop(0);
    await result.catch(() => {});
    await tail.stop();
    store.close();
    RT.store = null;
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
