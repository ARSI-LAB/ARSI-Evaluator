import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { openHarnessEvidence, harnessResult, type FileManifest, type ModelRequest } from "arsi-evaluator";
import { RequestRecorder } from "../../../src/core/artifacts/request-observations.js";
import { LocalRunStore } from "../../../src/plugins/stores/local.js";
import { buildFileManifest } from "../../../src/core/artifacts/artifacts.js";
import { publishDiagnostic } from "../../../src/core/artifacts/diagnostic.js";
import { snapshotSummary, snapshotTrace } from "../collector/snapshot-privacy.js";
import { exportSnapshot } from "../collector/views.js";
import { fixtureTrajectory, setHarnessVerdict, fixtureFailure, storeRecord, storeKey, storeRun } from "../../../tests/fixtures/results/store-fixture.js";
import { TracerClient } from "../client.js";
import { importDirectory, importStatic, parseFilesPayload } from "../collector/importer.js";
import { broadcast, enqueue, handleDoc } from "../collector/ingest.js";
import { registerIngestRoutes } from "../collector/routes-ingest.js";
import { registerQueryRoutes } from "../collector/routes-query.js";
import { Router } from "../collector/server.js";
import { RT, State, type Cfg } from "../collector/runtime.js";
import { TraceStore } from "../collector/trace-store.js";
import { parseTracerConfig } from "../config.js";
import { LiveRequests } from "../live-requests.js";
import { observationBatch } from "../observations.js";
import { TracerStore } from "../store.js";

const sample = (): ModelRequest => ({ id: randomUUID(), revision: 1, status: "running", source: "relay",
  stream: "events", startedAt: 10000 });

function collector() {
  const cfg: Cfg = { host: "localhost", port: 0, view: "", token: "", maxQueue: 4, maxBody: 65536, workers: 1,
    sampleRate: 1, maxBatches: 8, maxSeen: 8, subQueue: 2, db: ":memory:", spool: ".scratch",
    shutdownTimeout: 0, replayMax: 10, retentionDays: 0, retentionInterval: 1 };
  const db = new TraceStore(":memory:");
  RT.start(cfg, new State(cfg), db);
  return db;
}

test("sealed snapshots win over delayed, duplicate and abandoned previews, including after deletion", () => {
  const db = collector();
  try {
    const first = sample();
    const current: ModelRequest = { ...first, revision: 2, ttftMs: 132, firstReasoningMs: 132 };
    const done: ModelRequest = { ...current, revision: 3, status: "completed", durationMs: 700 };
    const send = (requests: ModelRequest[], sealed = false) => db.observe([observationBatch({
      key: storeKey, schemaVersion: 1, sealed, dropped: 0, reduced: 0, requests })]);
    const rows = () => [...db.requests(storeKey.runId)].map(row => row.request);
    send([current]);
    const preview = db.changeToken();
    expect(send([first]).size).toBe(0);
    expect(send([current]).size).toBe(0);
    expect(db.changeToken()).toBe(preview);
    expect(rows()).toEqual([current]);
    send([done]);
    send([{ ...first, revision: 4 }]);
    expect(rows()).toEqual([done]);
    send([sample()]);
    send([done], true);
    const sealed = db.changeToken();
    expect(send([sample()]).size).toBe(0);
    expect(send([done], true).size).toBe(0);
    expect(db.changeToken()).toBe(sealed);
    expect(rows()).toEqual([done]);
    expect(send([{ ...done, outputTokens: 5 }], true)).toEqual(new Set([storeKey.runId]));
    expect(rows()).toEqual([{ ...done, outputTokens: 5 }]);
    expect(() => send([first], true)).toThrow();
    db.deleteEpoch(storeKey.runId);
    expect(rows()).toHaveLength(0);
    expect(db.observationAttempts(storeKey.runId)).toHaveLength(0);
  } finally { db.close(); }
});

test("transactional writes roll back related rows, preserve first sight and avoid repeated outcome writes", () => {
  const db = collector();
  try {
    const { runId, unitId, attemptId } = storeKey;
    const data = { task_id: unitId, attempt_id: attemptId, complete: true, status: "completed", success: true };
    db.upsertRun(runId);
    expect(() => db.write(() => {
      db.putTrace(runId, attemptId, 0, "trajectory", {});
      throw Error("session failed");
    })).toThrow(/session failed/u);
    expect(db.listTraces(runId)).toEqual([]);
    const request = sample();
    const batch = { key: storeKey, schemaVersion: 1, sealed: false, dropped: 0, reduced: 0, requests: [request] } as const;
    const clock = vi.spyOn(Date, "now").mockReturnValue(12000);
    try {
      db.observe([observationBatch(batch)]);
      clock.mockReturnValue(18000);
      db.observe([observationBatch({ ...batch, sealed: true, requests: [{ ...request, status: "completed", revision: 2 }] })]);
      expect([...db.requests(runId)][0]?.firstSeen).toBe(12000);
    } finally { clock.mockRestore(); }
    db.addOutcome(runId, data, 1);
    db.finishRun(runId);
    const token = db.changeToken();
    db.addOutcome(runId, data, 1);
    db.finishRun(runId);
    expect(db.changeToken()).toBe(token);
    expect(db.listAttempts(runId)).toHaveLength(1);
    expect(db.listOutcomes(runId)).toHaveLength(1);
  } finally { db.close(); }
});

test("live queue coalesces updates and remains bounded while the collector is stopped", async () => {
  const gate = Promise.withResolvers<void>();
  const accepted: ModelRequest[] = [];
  const warn = vi.fn();
  const queue = new LiveRequests(async updates => {
    for (const batch of updates) accepted.push(...batch.requests);
    await gate.promise;
  }, warn);
  const request = sample();
  for (let n = 1; n <= 1000; n++) queue.put(storeKey, { ...request, revision: n });
  const flushing = queue.flush();
  expect(accepted).toEqual([{ ...request, revision: 1000 }]);
  for (let n = 0; n < 2500; n++) queue.put(storeKey, sample());
  expect(warn).toHaveBeenCalledTimes(1);
  gate.resolve();
  await flushing;
  expect(accepted.length).toBe(2049);
});

test("finishing one epoch is independent of other pending and later uploads", async () => {
  const db = collector();
  try {
    enqueue("other", "other");
    enqueue("mine", "run");
    let finished = false;
    const waiting = RT.st.waitForRun("run").then(() => { finished = true; });
    enqueue("new", "run");
    await Promise.resolve();
    expect(finished).toBe(false);
    RT.st.accepted.get("mine")!.complete();
    await waiting;
    expect(finished).toBe(true);
  } finally { db.close(); }
});

test("one shutdown deadline bounds a stalled mirror, including subsequent disposal", async () => {
  const gate = Promise.withResolvers<void>();
  const warn = vi.fn();
  const client = new TracerClient(parseTracerConfig({ autostart: false, timeoutMs: 250 }), warn);
  vi.useFakeTimers();
  try {
    const stopped = client.drain(() => gate.promise);
    await vi.advanceTimersByTimeAsync(250);
    await stopped;
    expect(client.stopped).toBe(true);
    const again = vi.fn(async () => {});
    await client.drain(again);
    expect(again).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    vi.useRealTimers();
  }
});

test("SSE resumes by cursor, scopes replay to the selected run, and bounds slow subscribers", async () => {
  const db = collector();
  const router = new Router(RT.cfg.maxBody);
  registerIngestRoutes(router);
  registerQueryRoutes(router);
  const server = createServer((req, res) => { void router.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No test port");
    const base = "http://127.0.0.1:" + address.port;
    const connect = async (id = "", metrics = false) => {
      const response = await fetch(base + "/v1/stream?epoch=r" + (metrics ? "&metrics=1" : ""), {
        headers: { "last-event-id": id }, signal: AbortSignal.timeout(10000),
      });
      const reader = response.body!.getReader();
      const read = async (event: string) => {
        let text = "";
        while (!text.includes(event)) {
          const next = await reader.read();
          if (next.done) throw Error("Missing SSE event " + event);
          text += Buffer.from(next.value).toString();
        }
        return text;
      };
      const replay = await read("event: checkpoint");
      return { read, replay, close: () => reader.cancel() };
    };
    db.putTrace("r", "one", 0, "trajectory", { value: "original-trace" });
    db.putTrace("r", "two", 0, "trajectory", { value: "second-trace" });
    db.putTrace("r", "perf", 1, "summary", { value: "summary-only" });
    db.putTrace("other", "one", 0, "trajectory", { value: "other-run" });
    const initial = await connect();
    expect(initial.replay).toContain("original-trace");
    expect(initial.replay).not.toContain("other-run");
    const id = initial.replay.match(/id: (\S+)\nevent: checkpoint/u)?.[1];
    expect(id).toBeTruthy();
    await initial.close();
    db.putTrace("r", "one", 0, "trajectory", { value: "new-trace" });
    broadcast({ epoch: "r", session: "one", kind: "trajectory" });
    const resumed = await connect(id);
    expect(resumed.replay).toContain("new-trace");
    expect(resumed.replay).not.toContain("second-trace");
    await resumed.close();
    const replaced = await connect("old-process/1");
    expect(replaced.replay).toContain("second-trace");
    await replaced.close();
    const compact = await connect("", true);
    expect(compact.replay).toContain("summary-only");
    expect(compact.replay).not.toContain("second-trace");
    broadcast({ epoch: "r", session: "one", kind: "trajectory", text: "large-private-trajectory" });
    expect(await compact.read("observations")).not.toContain("large-private-trajectory");
    for (let i = 0; i < 20; i++) broadcast({ epoch: "r", kind: "observations" });
    expect(RT.st.metrics.sse_dropped).toBeGreaterThan(0);
    await compact.close();
    const query = async () => (await fetch(base + "/v1/observations?epoch=" + storeKey.runId)).json();
    const put = async (request: ModelRequest) => {
      const response = await fetch(base + "/v1/observations", { method: "POST",
        body: JSON.stringify([{ key: storeKey, schemaVersion: 1, sealed: false, requests: [request], dropped: 0, reduced: 0 }]) });
      expect(response.status).toBe(200);
    };
    const live = sample();
    await put(live);
    expect(db.listEpochs().some(row => row.epoch === storeKey.runId)).toBe(true);
    expect(await query()).toMatchObject({ model: { groups: [{ waiting: 1 }] } });
    await put({ ...live, revision: 2, ttftMs: 132, firstReasoningMs: 132 });
    expect(await query()).toMatchObject({ model: { groups: [{ waiting: 0, stats: { ttftMs: { p50: 132 } } }] } });
    db.addOutcome(storeKey.runId, { task_id: storeKey.unitId, attempt_id: storeKey.attemptId, status: "failed" }, 1);
    expect(await query()).toMatchObject({ model: { items: [{ status: "interrupted" }] } });
    const tooLarge = await fetch(base + "/v1/observations", { method: "POST", body: "x".repeat(RT.cfg.maxBody + 1) });
    expect(tooLarge.status).toBe(413);
    const invalid = await fetch(base + "/v1/observations", { method: "POST", body: "[{}]" });
    expect(invalid.status).toBe(400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test("live Store, run import and upload agree on calls, retry history and official selection", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-observations-"));
  const run = { ...storeRun, protocol: { ...storeRun.protocol, root: "custom-root" } };
  const online = collector();
  const offline = new TraceStore(":memory:");
  const client = new TracerClient(parseTracerConfig({ autostart: false }), () => {});
  vi.spyOn(client, "begin").mockResolvedValue();
  vi.spyOn(client, "observations").mockImplementation(async batches => { online.observe(batches); });
  vi.spyOn(client, "ingest").mockImplementation(async (id, lines) => {
    for (const line of lines) await handleDoc(id, JSON.parse(line));
  });
  const store = new TracerStore(new LocalRunStore(), client, () => {});
  const show = (db: TraceStore) => ({
    calls: [...db.requests(run.runId)].map(item => item.request),
    attempts: db.listAttempts(run.runId).map(row => [row.attempt_id, row.ordinal, row.status, row.latency_ms]),
    outcomes: db.listOutcomes(run.runId).map(row => [row.task_id, row.success, row.attempt_id]),
  });
  try {
    await store.create(root, run, {});
    for (const id of ["z-first", "a-second"]) {
      const key = { ...storeKey, attemptId: id };
      const paths = await store.allocate(key);
      const record = storeRecord(key);
      const first = id === "z-first";
      if (first) {
        record.executionStatus = "failed";
        record.errors = [fixtureFailure("solve", "SOLVER_PROCESS_CRASHED", "fixture")];
        record.assessment = { status: "unavailable", reason: "retry" };
        delete record.result;
      }
      const recorder = new RequestRecorder(key, item => store.observeModelRequest(key, item));
      const request = sample();
      recorder.observe(request);
      recorder.observe({ ...request, revision: 2, ttftMs: 13, firstTextMs: 13, durationMs: 17, outputTokens: 5,
        status: first ? "error" : "completed" });
      const files: FileManifest = { schemaVersion: 3, files: [], missing: [] };
      expect(await recorder.seal(paths.root, files, first)).toBe(true);
      expect(Boolean(files.inlineObservations)).toBe(first);
      await store.commit(record, files);
    }
    await store.flush();
    const expected = show(online);
    expect(expected.calls).toHaveLength(2);
    expect(expected.attempts).toEqual([["z-first", 1, "failed", 1000], ["a-second", 2, "completed", 1000]]);
    expect(expected.outcomes).toEqual([[storeKey.unitId, 1, "a-second"]]);
    expect((await store.snapshot()).records).toHaveLength(1);
    const runDir = join(root, run.runId);
    RT.store = offline;
    for (let i = 0; i < 2; i++) {
      expect(await importDirectory(runDir)).toMatchObject({ results: 2, requests: 2 });
      expect(show(offline)).toEqual(expected);
    }
    const payload: Array<{ path: string; text: string }> = [];
    for (const entry of await readdir(runDir, { recursive: true })) {
      if (!/(?:manifest|allocation|files|result)\.json$|observations\.jsonl$/u.test(entry)) continue;
      payload.push({ path: entry.replaceAll("\\", "/"), text: await readFile(join(runDir, entry), "utf8") });
    }
    offline.purge(false);
    await importStatic(parseFilesPayload(payload), "", "test");
    expect(show(offline)).toEqual(expected);
    const result = payload.find(item => item.path.endsWith("result.json"))!;
    const original = result.text;
    result.text = original.replace("run-1", "run-2");
    expect(() => parseFilesPayload(payload)).toThrow(/allocation/u);
    result.text = original;
    const inline = payload.find(item => item.path.endsWith("files.json") && item.text.includes("inlineObservations"))!;
    const valid = inline.text;
    inline.text = valid.replace(/"sha256":\s*"[a-f0-9]{64}"/u, '"sha256": "invalid"');
    expect(() => parseFilesPayload(payload)).toThrow(/checksum/u);
    inline.text = valid;
    const evidence = payload.find(item => item.path.endsWith("observations.jsonl"))!;
    evidence.text += " ";
    expect(() => parseFilesPayload(payload)).toThrow(/checksum/u);
    await writeFile(join(runDir, evidence.path), evidence.text);
    await expect(importDirectory(runDir)).rejects.toThrow(/checksum/u);
  } finally {
    await store.close();
    online.close();
    offline.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("live, folder import, upload and safe HTML agree with the SDK without disclosing private evidence", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/tracer-evidence-"));
  const online = collector();
  RT.cfg.view = resolve("plugins/tracer/collector/view");
  const offline = new TraceStore(":memory:");
  const client = new TracerClient(parseTracerConfig({ autostart: false }), () => {});
  const sent: string[] = [];
  vi.spyOn(client, "begin").mockResolvedValue();
  vi.spyOn(client, "ingest").mockImplementation(async (id, lines) => {
    for (const line of lines) {
      if (line.includes("resultRecord")) sent.push(line);
      await handleDoc(id, JSON.parse(line));
    }
  });
  const key = { ...storeKey, unitId: "b" };
  const { runId, unitId, attemptId } = key;
  const store = new TracerStore(new LocalRunStore(), client, () => {});
  const evidence = (db: TraceStore) => db.harnessEvidence(runId, unitId, attemptId);
  try {
    await store.create(root, storeRun, {});
    const paths = await store.allocate(key);
    const record = storeRecord(key);
    const prompt = "Public task </script><script>throw 42</script>";
    const result = harnessResult(record);
    if (!result) throw new Error("Expected Harness result");
    result.task = { prompt, answer: "HIDDEN_reference" };
    setHarnessVerdict(record, { passed: false, score: 0, details: {
      failedChecks: [{ name: "smoke", detail: "HIDDEN_detail" }], log: "HIDDEN_log" } });
    const trace = JSON.parse(fixtureTrajectory([1, 2], key));
    Object.assign(trace.steps[0], {
      message: "HIDDEN_message", reasoning_content: "HIDDEN_reasoning",
      extra: { invocation: { status: "failed", error: "HIDDEN_failure" } },
      tool_calls: [{ tool_call_id: "c1", function_name: "read", arguments: { file: "/home/HIDDEN_host" } }],
      observation: { results: [{ source_call_id: "c1", content: "HIDDEN_body", extra: { isError: false, info: "HIDDEN_status" } }] },
    });
    await writeFile(join(paths.root, "trajectory.json"), JSON.stringify(trace));
    const files = await buildFileManifest(paths.root, []);
    const entry = files.files.find(file => file.path === "trajectory.json");
    if (!entry) throw new Error("Expected trajectory");
    Object.assign(entry, { kind: "trajectory", format: "atif", primary: true });
    const raw = { schemaVersion: 1, key, inputs: [{ benchmarkStep: null, promptSource: "result",
      promptDigest: createHash("sha256").update(prompt).digest("hex") }], verification: "checks",
      events: [{ kind: "resource", source: "pi", type: "skill", name: "debug", scope: "user", fact: "read",
        status: "yes", benchmarkStep: null, callId: "c1" }], dropped: { inputs: 0, events: 0, steps: [] } };
    expect(await publishDiagnostic(paths.root, files, "harness-observations", "json", Buffer.from(JSON.stringify(raw)))).toBe(true);
    await store.commit(record, files);
    await store.flush();
    expect(sent).toHaveLength(1);
    expect(sent.join("")).not.toMatch(/HIDDEN_|Answer: 42/u);
    const directory = join(root, runId);
    const sdk = await openHarnessEvidence({ directory, unitIds: [unitId] });
    const view = await sdk.getAttempt(key);
    expect(view.outcome).toBe("failed");
    expect(view.verification?.overall.checks).toEqual([{ id: "smoke", status: "failed" }]);
    const actual = evidence(online);
    expect(actual?.task).toEqual(view.task);
    expect(actual?.verification).toEqual(expect.objectContaining({ overall: view.verification?.overall, steps: [] }));
    expect(view.resources).toMatchObject(actual?.resources ?? {});
    expect(online.attemptLabels(runId)).toMatchObject([{ selected: true, outcome: "failed" }]);
    expect(JSON.stringify(online.listAttempts(runId))).not.toContain("Public task");
    const full = exportSnapshot(runId, true, "zh");
    expect(full.headers?.["content-disposition"]).toContain("-full.html");
    expect(full.text).not.toMatch(/HIDDEN_(?:reference|detail|log)|Answer: 42/u);
    expect(full.text).not.toContain(prompt);
    const original = JSON.parse(full.text?.match(/window\.__SNAPSHOT__=(.+?);<\/script>/u)?.[1] ?? "{}");
    expect(original.disclosure).toBe("full");
    expect(original.docs[0].steps[0]).toMatchObject(trace.steps[0]);
    expect(original.rewards[0].harness).toEqual(actual);
    const metrics = exportSnapshot(runId, false, "zh");
    expect(metrics.text).not.toContain("HIDDEN_");
    expect(JSON.parse(metrics.text?.match(/window\.__SNAPSHOT__=(.+?);<\/script>/u)?.[1] ?? "{}")).not.toHaveProperty("docs");
    const shared = exportSnapshot(runId, true, "zh", "public");
    expect(shared.headers?.["content-disposition"]).toContain("-redacted.html");
    const html = shared.text;
    expect(html).toBeDefined();
    expect(html).not.toMatch(/HIDDEN_|Answer: 42/u);
    expect(html).not.toContain(prompt);
    const snapshot = JSON.parse(html?.match(/window\.__SNAPSHOT__=(.+?);<\/script>/u)?.[1] ?? "{}");
    expect(snapshot.disclosure).toBe("public");
    expect(snapshot.rewards[0].harness).toEqual(actual);
    expect(snapshot.docs[0].steps[0].tool_calls[0].tool_call_id).toBe("c1");
    expect(snapshot.docs[0].steps[0].tool_calls[0].arguments).toEqual({});
    expect(snapshot.observations).toEqual({ ...original.observations, updated: expect.any(Number) });
    expect(online.listTraces(runId)[0]?.payload).toMatchObject({ steps: trace.steps });
    RT.store = offline;
    await importDirectory(directory);
    expect(evidence(offline)).toEqual(actual);
    const payload: Array<{ path: string; text: string }> = [];
    for (const entry of await readdir(directory, { recursive: true })) {
      if (!/(?:manifest|allocation|files|result|trajectory|harness-observations)\.json$/u.test(entry)) continue;
      payload.push({ path: entry.replaceAll("\\", "/"), text: await readFile(join(directory, entry), "utf8") });
    }
    offline.purge(false);
    expect(evidence(offline)).toBeNull();
    await importStatic(parseFilesPayload(payload), "", "test");
    expect(evidence(offline)).toEqual(actual);
    const broken = payload.find(item => item.path.endsWith("harness-observations.json"));
    if (!broken) throw new Error("Missing diagnostic");
    broken.text += " ";
    await importStatic(parseFilesPayload(payload), "", "test");
    expect(evidence(offline)).toMatchObject({ outcome: "failed", issue: "integrity_failure", task: { status: "missing" } });
  } finally {
    await store.close();
    online.close();
    offline.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("shareable snapshots preserve child links and AgentX counters without native payloads", () => {
  const trajectory = snapshotTrace({ steps: [{
    extra: { tool_invocations: [{ start_timestamp: 10, end_timestamp: 14, payload: "HIDDEN_args" }] },
    observation: { results: [{ subagent_trajectory_ref: [
    { session_id: "child", location: "HIDDEN_path" }], content: "HIDDEN_body" }] } }],
    subagent_trajectories: [{ session_id: "child", steps: [{ message: "HIDDEN_solution", metrics: { prompt_tokens: 12 } }] }] });
  const summary = snapshotSummary({ kind: "agentx", telemetry: { sources: [{ kind: "ascend", deviceId: 1,
    endpoint: "HIDDEN_address", errors: ["HIDDEN_error"] }] }, profiling: { ttft: { p50: 127 } },
    workload: { concurrency: 4, variant: "steady", user: "HIDDEN_name" }, output: "HIDDEN_output" });
  expect(trajectory).toMatchObject({ subagent_trajectories: [{ session_id: "child", steps: [{ metrics: { prompt_tokens: 12 } }] }],
    steps: [{ extra: { tool_invocations: [{ start_timestamp: 10, end_timestamp: 14 }] },
      observation: { results: [{ subagent_trajectory_ref: [{ session_id: "child" }] }] } }] });
  expect(summary).toMatchObject({ kind: "agentx", workload: { concurrency: 4, variant: "steady" }, profiling: { ttft: { p50: 127 } },
    telemetry: { sources: [{ kind: "ascend", deviceId: 1 }] } });
  expect(JSON.stringify([summary, trajectory, snapshotTrace({ private: "HIDDEN_legacy" })])).not.toContain("HIDDEN_");
});
