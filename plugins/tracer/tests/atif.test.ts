import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { TrajectoryWriter } from "arsi-evaluator";
import { assertAtif } from "../../../src/core/artifacts/read-atif.js";
import { readTrajectoryPrefix } from "../../../src/core/artifacts/trajectory-recovery.js";
import { handleDoc } from "../collector/ingest.js";
import { importStatic } from "../collector/importer.js";
import { RT, State, type Cfg } from "../collector/runtime.js";
import { TraceStore } from "../collector/trace-store.js";

test.each([
  ["legacy", {}, 1],
  ["partially timed", { ended_at: "2026-12-09T09:36:00Z" }, 1],
  ["measured", { timing_source: "runtime" }, 4],
  ["invalid measured interval", { timing_source: "runtime", ended_at: "2026-12-09T09:34:58Z" }, 1],
])("the waterfall and list use the correct time source for %s tool spans", async (_name, extra, expected) => {
  const view = await readFile(new URL("../collector/view/core.js", import.meta.url), "utf8");
  const stepTime = Date.parse("2026-12-09T09:35:00Z") / 1000;
  const trace = { steps: [{ source: "agent", message: "", extra: { invocation: { start_timestamp: stepTime,
    end_timestamp: stepTime + 1 } }, tool_calls: [{ tool_call_id: "read-1", function_name: "read", arguments: {} }],
    observation: { results: [{ source_call_id: "read-1", content: "done", extra: {
      started_at: "2026-12-09T09:35:00Z", ended_at: "2026-12-09T09:35:04Z", ...extra,
    } }] } }] };
  const timing = runInNewContext(`${view}
    build(trace);
    const tool = ROWS.find(row => row.kind === "tool");
    ({ tool: tool.e - tool.s, total: T1 - T0, label: durOf(trace) });`,
    { trace, tr: (label: string) => label, argPreview: () => "" });
  expect(timing).toEqual({ tool: expected, total: expected, label: expected.toFixed(2) + "s" });
});

test("published ATIF checkpoints survive ingestion, outcome delivery and offline reimport unchanged", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/atif-ingest-"));
  const key = { runId: "run", taskId: "task", attemptId: "try" };
  const cfg: Cfg = { host: "localhost", port: 0, view: "", token: "", maxQueue: 2, maxBody: 65536, workers: 1,
    sampleRate: 1, maxBatches: 8, maxSeen: 8, subQueue: 2, db: ":memory:", spool: root,
    shutdownTimeout: 0, replayMax: 10, retentionDays: 0, retentionInterval: 1 };
  const db = new TraceStore(":memory:");
  RT.start(cfg, new State(cfg), db);
  await mkdir(join(root, "agent"));
  const path = join(root, "agent", "trajectory.json");
  const writer = new TrajectoryWriter(path, key);
  try {
    await writer.append("start", { solver: "test", prompt: "Read notes" });
    await writer.append("tool_call", { callId: "c1", tool: "read", input: { path: "notes" } }, true);
    const partial = JSON.parse(await readFile(path, "utf8"));
    expect((await readTrajectoryPrefix(root, key)).state).toBe("partial");
    await handleDoc(null, partial);
    await writer.append("tool_result", { callId: "c1", result: "hello" });
    await writer.append("usage", { inputTokens: 5, outputTokens: 2 });
    await writer.append("end", { status: "completed", finalText: "hello" });
    const text = await readFile(path, "utf8");
    const doc: unknown = JSON.parse(text);
    assertAtif(doc, key);
    expect(doc.steps.find(step => step.tool_calls)).toMatchObject({
      tool_calls: [{ tool_call_id: "c1", function_name: "read", arguments: { path: "notes" } }],
      observation: { results: [{ source_call_id: "c1", content: "hello" }] },
    });
    expect((await readTrajectoryPrefix(root, key)).state).toBe("complete");
    expect(() => assertAtif(doc, { ...key, taskId: "different" })).toThrow();
    await handleDoc(null, doc);
    await handleDoc(null, partial);
    await handleDoc(null, { key, executionStatus: "completed", verdict: { passed: true } });
    expect(db.listTraces("run", "try").map(trace => trace.payload)).toStrictEqual([doc]);
    expect(db.listEvents("run", "try")).toEqual([]);
    expect(await importStatic([["agent/trajectory.json", text]], "offline", "")).toMatchObject({ trajectory: 1 });
    expect(db.listTraces("offline", "try").map(trace => trace.payload)).toStrictEqual([doc]);
    expect(db.listEvents("offline", "try")).toEqual([]);
    const phase = { ...doc, trajectory_id: "try/performance", extra: { ...doc.extra, step_path: "performance" } };
    const imported = await importStatic([
      ["performance/agent/trajectory.json", JSON.stringify(phase)],
      ["performance/agentx-summary.json", JSON.stringify({ kind: "agentx" })],
    ], "phase-run", "");
    expect(imported).toMatchObject({ summary: 1, trajectory: 1 });
    expect(db.listTraces("phase-run", "try/performance").map(trace => trace.kind).sort()).toEqual(["summary", "trajectory"]);
  } finally {
    await writer.close();
    db.close();
    RT.store = null;
    await rm(root, { recursive: true, force: true });
  }
});
