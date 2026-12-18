import { testUnits } from "../../../tests/fixtures/results/units.js";
import { fixtureFailure, fixtureTrajectory, inferenceIdentity, storeRun, storeRecord, measurementRecord } from "../../../tests/fixtures/results/store-fixture.js";
import { buildFileManifest } from "../../../src/core/artifacts/artifacts.js";
import { moveStepEvidence } from "../../../src/core/artifacts/step-evidence.js";
import { LocalRunStore } from "../../../src/plugins/stores/local.js";
import { TracerClient } from "../client.js";
import { parseTracerConfig } from "../config.js";
import { TracerStore } from "../store.js";
import { outcomeFromResult } from "../collector/outcome.js";
import { conclusionOf, exportAnalysis } from "../collector/analysis-service.js";
import { conclusionMarkdown } from "../collector/conclusion.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { TrajectoryWriter } from "arsi-evaluator";
import { assertAtif } from "../../../src/core/artifacts/read-atif.js";
import { readTrajectoryPrefix } from "../../../src/core/artifacts/trajectory-recovery.js";
import { handleDoc } from "../collector/ingest.js";
import { collectDirEntries, importStatic } from "../collector/importer.js";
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

function collector(root: string) {
  const cfg: Cfg = { host: "localhost", port: 0, view: "", token: "", maxQueue: 2, maxBody: 65536, workers: 1,
    sampleRate: 1, maxBatches: 8, maxSeen: 8, subQueue: 2, db: ":memory:", spool: root,
    shutdownTimeout: 0, replayMax: 10, retentionDays: 0, retentionInterval: 1 };
  const db = new TraceStore(":memory:");
  RT.start(cfg, new State(cfg), db);
  return db;
}

test("execution timeouts count as errors independently of pass/fail and reward", async () => {
  const db = collector(resolve(".scratch"));
  const runId = "timeout-summary";
  try {
    await handleDoc(null, storeRecord({ runId, unitId: "pass", attemptId: "pass" }));
    for (const [unitId, status, phase, code] of [
      ["verify-timeout", "timed-out", "verify", "VERIFY_TIMEOUT"],
      ["solver-timeout", "timed-out", "solve", "SOLVER_AGENT_TIMEOUT"],
      ["failed", "failed", "verify", "VERIFY_EXEC_FAILED"],
      ["cancelled", "cancelled", "execute", "RUN_CANCELLED"],
    ] as const) {
      const row = storeRecord({ runId, unitId, attemptId: unitId });
      row.executionStatus = status;
      row.errors = [fixtureFailure(phase, code, unitId)];
      row.assessment = phase === "solve" ? { status: "valid", passed: false, score: 0 } : { status: "unavailable", reason: code };
      row.result = { schema: "harness.result", version: 1, payload: { solve: null, verdict: null } };
      await handleDoc(null, row);
    }
    db.finishRun(runId);
    expect(db.getOutcome(runId, "verify-timeout")).toMatchObject({ status: "timed-out", success: null, reward: null });
    expect(db.getOutcome(runId, "solver-timeout")).toMatchObject({ status: "timed-out", success: false, reward: 0 });
    const report = conclusionOf(runId);
    expect(report.metrics).toMatchObject({ tasks: 5, success_samples: 2, success_rate: 0.5, reward_mean: 0.5 });
    expect(report.task_summary).toMatchObject({ passed: 1, failed: 1, errored: 3 });
    expect(conclusionMarkdown(report)).toContain("Passed 1 / failed 1 / errored 3");
    db.addOutcome(runId, { task_id: "external", status: "timeout", success: null });
    expect(conclusionOf(runId).task_summary).toMatchObject({ errored: 4, failed: 1 });
  } finally {
    db.close();
    RT.store = null;
  }
});

test("exported feedback and verdict agree when timeouts remove the parent's failures", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-judgments-"));
  const db = collector(root);
  try {
    db.upsertRun("base", "base");
    db.upsertRun("candidate", "candidate", "base");
    for (let i = 0; i < 40; i++) {
      const unitId = String(i);
      db.addOutcome("base", { task_id: unitId, success: i < 20 });
      db.addOutcome("candidate", {
        task_id: unitId, success: i < 20 ? true : null, status: i < 20 ? "completed" : "timed-out",
      });
    }
    db.finishRun("base");
    db.finishRun("candidate");
    const report = conclusionOf("candidate");
    expect(report.task_summary).toMatchObject({ comparable_pass_fail: 20, errored: 20, failed: 0 });
    expect(report.verdict).toMatchObject({ decision: "inconclusive", reasons: [{ code: "judgment_set_changed" }] });
    exportAnalysis("candidate", root);
    const saved: unknown = JSON.parse(await readFile(join(root, "analysis", "feedback.json"), "utf8"));
    expect(saved).toMatchObject({
      delta_vs_parent: report.delta_vs_parent,
      conclusion: { delta_vs_parent: report.delta_vs_parent, verdict: report.verdict },
    });
    expect(await readFile(join(root, "analysis", "conclusion.md"), "utf8")).toContain("20 tasks judged in both runs");
  } finally {
    db.close();
    RT.store = null;
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])("live measurement summaries join their own archived trajectories (reopen=%s)", async reopen => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-measurement-"));
  const db = collector(root);
  const client = new TracerClient(parseTracerConfig({ autostart: false }), () => {});
  vi.spyOn(client, "begin").mockResolvedValue();
  vi.spyOn(client, "ingest").mockImplementation(async (session, lines) => {
    for (const line of lines) await handleDoc(session, JSON.parse(line));
  });
  const store = new TracerStore(new LocalRunStore(), client, () => {});
  const key = { runId: storeRun.runId, unitId: "point", attemptId: "try" };
  try {
    await store.create(root, { ...storeRun, source: null, units: testUnits([]), protocol: inferenceIdentity }, {});
    await store.updateRun({ source: storeRun.source, units: [{id: key.unitId, directory:"c1", dimensions:1}], requestedMetrics: ["service/requests"] });
    if (reopen) {
      await store.close();
      await store.open(join(root, key.runId));
    }
    const paths = await store.allocate(key);
    const phases = ["performance", "profiling"];
    for (const phase of phases) {
      await mkdir(join(paths.root, "driver"), { recursive: true });
      await writeFile(join(paths.root, "driver", "trajectory.json"), fixtureTrajectory([1, 2], key));
      await moveStepEvidence(paths.root, phase, key, ["driver"], "driver/trajectory.json");
      await writeFile(join(paths.root, phase, "agentx-summary.json"), JSON.stringify({ kind: "agentx", phase }));
    }
    const inventory = await buildFileManifest(paths.root, []);
    for (const file of inventory.files) {
      const stage = file.path.split("/")[0];
      Object.assign(file, file.path.endsWith("trajectory.json") ? { kind: "trajectory", format: "atif", stage } : { kind: "agentx-summary", stage });
    }
    await store.commit(measurementRecord(key), inventory);
    await store.flush();
    for (const phase of phases) {
      const traces = db.listTraces(key.runId, key.attemptId + "/" + phase);
      expect(traces.map(trace => trace.kind).sort()).toEqual(["summary", "trajectory"]);
      expect(traces.find(trace => trace.kind === "summary")?.payload).toMatchObject({ phase });
    }
    expect(RT.st.metrics.deduped).toBe(0);
  } finally {
    await store.close();
    db.close();
    RT.store = null;
    await rm(root, { recursive: true, force: true });
  }
});

test("published ATIF checkpoints survive ingestion, outcome delivery and offline reimport unchanged", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/atif-ingest-"));
  const key = { runId: "run", unitId: "task", attemptId: "try" };
  const db = collector(root);
  await mkdir(join(root, "agent"));
  const path = join(root, "agent", "trajectory.json");
  const writer = new TrajectoryWriter(path, key);
  try {
    await writer.append("start", { solver: "test", prompt: "Read notes" });
    await writer.append("tool_call", { callId: "c1", tool: "read", input: { path: "notes" } }, true);
    const partial = JSON.parse(await readFile(path, "utf8"));
    expect((await readTrajectoryPrefix(root, key, "agent/trajectory.json")).state).toBe("partial");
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
    expect((await readTrajectoryPrefix(root, key, "agent/trajectory.json")).state).toBe("complete");
    expect(() => assertAtif(doc, { ...key, unitId: "different" })).toThrow();
    await handleDoc(null, doc);
    await handleDoc(null, partial);
    await handleDoc(null, storeRecord(key));
    expect(db.getOutcome("run", "try")).toMatchObject({ reward: 1, success: true });
    const point = { ...key, unitId: "point", attemptId: "other" };
    await handleDoc(null, measurementRecord(point));
    expect(db.listOutcomes("run").find(o => o.task_id === "point")).toMatchObject({ success: null, reward: null });
    expect(outcomeFromResult({ key, executionStatus: "completed", verdict: { passed: true } })).toBeNull();
    expect(db.listTraces("run", "try").map(trace => trace.payload)).toStrictEqual([doc]);
    expect(await importStatic([["agent/trajectory.json", text]], "offline", "")).toMatchObject({ trajectory: 1 });
    expect(db.listTraces("offline", "try").map(trace => trace.payload)).toStrictEqual([doc]);
    const phase = { ...doc, trajectory_id: "try/performance", extra: { ...doc.extra, step_path: "performance" } };
    const imported = await importStatic([
      ["performance/arbitrary/trace.json", JSON.stringify(phase), "trajectory", "phase"],
      ["performance/summary.json", JSON.stringify({ kind: "agentx" }), "summary", "phase"],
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

test("offline discovery uses the registered ATIF document and skips component traces", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-inventory-"));
  try {
    await mkdir(join(root, "custom"));
    await writeFile(join(root, "allocation.json"), "{}");
    for (const path of ["custom/whole.json", "custom/part.json"]) {
      await writeFile(join(root, path), fixtureTrajectory());
    }
    const files = await buildFileManifest(root, []);
    for (const file of files.files) Object.assign(file, { kind: "trajectory", format: "atif", primary: file.path === "custom/whole.json" });
    await writeFile(join(root, "files.json"), JSON.stringify(files));
    expect(collectDirEntries(root).map(entry => entry[0])).toEqual(["custom/whole.json"]);
    await writeFile(join(root, "custom/whole.json"), "{}");
    expect(() => collectDirEntries(root)).toThrow("checksum");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each([0, 1, 2])("the committed primary trajectory wins after live revision %i", async revision => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-final-"));
  const db = collector(root);
  const client = new TracerClient(parseTracerConfig({ autostart: false }), () => {});
  vi.spyOn(client, "begin").mockResolvedValue();
  const accepted: number[] = [];
  vi.spyOn(client, "ingest").mockImplementation(async (session, lines) => {
    for (const line of lines) {
      const doc = JSON.parse(line);
      if (await handleDoc(session, doc) && doc.extra?.revision) accepted.push(doc.extra.revision);
    }
  });
  const store = new TracerStore(new LocalRunStore(), client, () => {});
  const record = storeRecord();
  const { key } = record;
  try {
    await store.create(root, { ...storeRun, protocol: { ...storeRun.protocol, liveTrajectory: "agent/trajectory.json" } }, {});
    const paths = await store.allocate(key);
    const work = join(root, "active");
    await mkdir(join(work, "agent"), { recursive: true });
    store.observeWorkspace(key, { ...paths, root: work });
    if (revision) {
      await writeFile(join(work, "agent/trajectory.json"), fixtureTrajectory(revision === 1 ? [1] : [1, 2], key));
      await vi.waitFor(() => expect(db.trajectoryRevision(key.runId, key.attemptId)).toBe(revision), { timeout: 3000 });
    }
    await rm(work, { recursive: true });
    const final = fixtureTrajectory([1, 2], key);
    await mkdir(join(paths.root, "agent"));
    await writeFile(join(paths.root, "agent/trajectory.json"), final);
    const files = await buildFileManifest(paths.root, []);
    Object.assign(files.files[0]!, { kind: "trajectory", format: "atif" });
    await store.commit(record, files);
    await store.flush();
    expect(accepted).toEqual(revision === 1 ? [1, 2] : [2]);
    expect(db.listTraces(key.runId, key.attemptId).filter(row => row.kind === "trajectory").map(row => row.payload))
      .toEqual([JSON.parse(final)]);
  } finally {
    await store.close();
    db.close();
    RT.store = null;
    await rm(root, { recursive: true, force: true });
  }
});
