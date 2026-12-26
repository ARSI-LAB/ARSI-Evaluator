import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import type { ModelRequest } from "arsi-evaluator";
import { inferenceMetrics } from "../collector/inference-metrics.js";
import { runMetrics } from "../collector/run-metrics.js";
import { combineTools, toolStats } from "../collector/tool-metrics.js";
import { TraceStore } from "../collector/trace-store.js";
import { observationBatch } from "../observations.js";

function request(patch: Partial<ModelRequest> = {}): ModelRequest {
  return { id: randomUUID(), status: "completed", source: "pi", revision: 1, startedAt: 1000,
    stream: "events", ...patch };
}

function observations(db: TraceStore, requests: ModelRequest[], sealed = true) {
  db.observe([observationBatch({ key: { runId: "run", unitId: "unit", attemptId: "done" },
    schemaVersion: 1, dropped: 0, reduced: 0, requests, sealed })]);
}

async function snapshotView(db: TraceStore, lang: "zh" | "en" = "zh") {
  const view = await readFile(new URL("../collector/view/observations.js", import.meta.url), "utf8");
  const core = await readFile(new URL("../collector/view/core.js", import.meta.url), "utf8");
  let click: (event: unknown) => void = () => { throw Error("No click handler"); };
  const panel = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [],
    addEventListener(name: string, callback: typeof click) {
      if (name === "click") click = callback;
    } };
  runInNewContext(core + "\n" + view, {
    document: { getElementById: () => panel, querySelector: () => ({}), addEventListener() {} },
    window: {}, getLang: () => lang, performance, setInterval() {},
    CUR_EPOCH: "", SNAP: { observations: runMetrics(db, "run") },
  });
  return (value: string, ob = "section") => {
    click({ target: { closest: () => ({ dataset: { ob, value } }) } });
    return panel.innerHTML;
  };
}

test("the request table renders a ticking status separately from measured TTFT", async () => {
  const db = new TraceStore(":memory:");
  try {
    const pending = request({ status: "running" });
    const render = async () => {
      const open = await snapshotView(db);
      const body = open("requests").split('class="ob-table ob-requests"')[1]!.split("</tbody>")[0]!;
      expect(body).toContain("SDK TTFT");
      return [...body.matchAll(/<td>(.*?)<\/td>/gu)].map(match => match[1]);
    };
    observations(db, [pending], false);
    const waiting = await render();
    expect(waiting[1]).toMatch(/已等待 <b data-wait="\d+">/u);
    expect(waiting[3]).toBe("—");
    observations(db, [{ ...pending, revision: 2, ttftMs: 25, firstReasoningMs: 25 }], false);
    const measured = await render();
    expect(measured[1]).not.toContain("data-wait");
    expect(measured[3]).toBe("25 ms");
  } finally { db.close(); }
});

test.each(["zh", "en"] as const)("request performance shows collection layers and filters by source in %s", async lang => {
  const db = new TraceStore(":memory:");
  try {
    observations(db, [request({ piTurn: 1, agentOffsetMs: 0, answerCandidate: true,
      ttftMs: 25, firstTextMs: 25, durationMs: 45 })]);
    db.addOutcome("run", { task_id: "unit", attempt_id: "done", status: "completed", complete: true }, 1);
    db.observe([observationBatch({ key: { runId: "run", unitId: "other", attemptId: "other" },
      schemaVersion: 1, dropped: 0, reduced: 0, sealed: true, requests: [
        request({ source: "relay", stream: "prefix", firstTextMs: 78, ttftMs: 78, durationMs: 83 }),
        request({ source: "relay", stream: "none", durationMs: 124 }),
      ] })]);
    const open = await snapshotView(db, lang);
    const title = lang === "zh" ? "模型请求性能" : "Model request performance";
    const sdk = lang === "zh" ? "SDK 层采集" : "SDK layer";
    const http = lang === "zh" ? "HTTP 层采集" : "HTTP layer";
    const call = lang === "zh" ? "模型调用序号" : "Model call number";
    const overview = open("overview");
    const requests = open("requests");
    const execution = open("execution");
    for (const html of [overview, requests, execution]) {
      expect(html.replace(/<[^>]*>/gu, " ")).not.toMatch(/\b(?:pi|relay|atif)\b/iu);
    }
    const heading = "<h4>" + title + '</h4><span class="ob-muted">';
    for (const html of [overview, requests]) {
      expect(html).toContain(heading + sdk);
      expect(html).toContain(heading + http);
    }
    expect(overview).toContain(http + (lang === "zh" ? " · TTFT 覆盖 1 / 2" : " · TTFT coverage 1 / 2"));
    expect(requests).toContain(call);
    expect(execution).toContain(call);
    const filtered = open("relay", "source");
    expect(filtered).toContain(http + " ×");
    expect(filtered).toContain("HTTP TTFT");
    expect(filtered).not.toContain(sdk);
    expect(filtered).not.toContain("25 ms");
    expect(open("pi", "source")).not.toContain("78 ms");
  } finally { db.close(); }
});

test("TTFT coverage, gap buckets, TPOT and filters respect source, overlapping starts and missing data", () => {
  const db = new TraceStore(":memory:");
  try {
    const first = request({ durationMs: 300, outputTokens: 3, inputTokens: 50, firstTextMs: 100, ttftMs: 100,
      chunks: 3, gaps: [0, 1, 0, 1, ...Array<number>(8).fill(0)], maxGapMs: 5 });
    const second = request({ startedAt: 1150, durationMs: 130, inputTokens: 400, outputTokens: 1, firstToolMs: 111, ttftMs: 111 });
    const failed = request({ startedAt: 1500, status: "error", durationMs: 170, firstReasoningMs: 110, ttftMs: 110,
      outputTokens: 8, retryOf: first.id, retryWaitMs: 2 });
    const relay = request({ source: "relay", durationMs: 600, startedAt: 5000, ttftMs: 505, firstTextMs: 505,
      outputTokens: 6, stream: "prefix", httpStatus: 200 });
    observations(db, [first, second, failed, relay,
      request({ startedAt: 1790, durationMs: 100, outputTokens: 0 }),
      request({ startedAt: 1800, durationMs: 10, source: "relay", stream: "none", httpStatus: 429, status: "error" })]);
    const metrics = runMetrics(db, "run");
    expect(metrics.model.total).toBe(6);
    expect(metrics.model.groups).toMatchObject([
      { source: "pi", ttftBasis: "sdk", n: 4, empty: 1, errors: 1, retries: 1, http: 0, failedOutput: { n: 1, value: 8 },
        gaps: { n: 2, p50: 2, p95: 8, max: 5 }, stats: {
          ttftMs: { n: 3, p50: 110, p95: 111, p99: 111 }, firstTextMs: { n: 1 }, tpotMs: { n: 1, mean: 100 } } },
      { source: "relay", ttftBasis: "http", prefix: 1, nonstream: 1, http: 2, limited: 1,
        stats: { ttftMs: { n: 1, p50: 505 }, tpotMs: { n: 0, mean: null } } },
    ]);
    const filtered = runMetrics(db, "run", { task: "uni", minConcurrency: 2, minInput: 300, maxInput: 400 });
    expect(filtered.model.items).toMatchObject([{ id: second.id, concurrency: 2 }]);
    expect(runMetrics(db, "run", { order: "ttftMs", source: "pi", offset: 1, limit: 1 }).model.items)
      .toMatchObject([{ id: failed.id }]);
  } finally { db.close(); }
});

test("committed totals do not hide a request with missing usage or an incomplete attempt", async () => {
  const db = new TraceStore(":memory:");
  try {
    const lost = request({ status: "error", durationMs: 320 });
    observations(db, [lost, request({ retryOf: lost.id, inputTokens: 34, outputTokens: 0, durationMs: 100 })]);
    db.addOutcome("run", { task_id: "unit", attempt_id: "done", status: "completed", complete: true,
      tokens: { totalTokens: 34, inputTokens: 34, outputTokens: 0 }, accounting_complete: false }, 1);
    const open = await snapshotView(db);
    const html = open("overview");
    expect(html).toContain("有合计的尝试 1 / 1");
    expect(html).toContain("用量不完整或未知 1");
    expect(html).toContain("已结束请求用量覆盖 1 / 2");
    expect(html).toContain("请求重试 1");
    expect(open("execution")).toContain("用量不完整");
  } finally { db.close(); }
});

test("time after last output includes an errored stream's terminal wait, but never inflates inter-chunk gaps", async () => {
  const db = new TraceStore(":memory:");
  try {
    const error = request({ status: "error", durationMs: 655347.413, lastOutputMs: 354381.02, ttftMs: 828.904,
      firstReasoningMs: 828.904, maxGapMs: 101066.187, chunks: 11543 });
    observations(db, [error, request({ status: "running", lastOutputMs: 12 }),
      request({ stream: "prefix", status: "completed", durationMs: 530 }),
      request({ durationMs: 100, lastOutputMs: 100, firstTextMs: 100, ttftMs: 100, chunks: 1 })], false);
    const { model } = runMetrics(db, "run");
    expect(model.groups[0]?.stats.afterLastOutputMs).toMatchObject({ n: 2, min: 0, max: 300966.393 });
    expect(model.groups[0]?.usagePairs).toBe(0);
    expect(model.items.find(row => row.id === error.id)).toMatchObject({ maxGapMs: 101066.187, afterLastOutputMs: 300966.393 });
    const open = await snapshotView(db);
    expect(open("overview")).toContain("已结束请求用量覆盖 0 / 3");
    expect(open("requests")).toContain("末次输出至结束");
  } finally { db.close(); }
});

test("clock steps never manufacture overlap within one session, including live and filtered requests", () => {
  const db = new TraceStore(":memory:");
  try {
    const start = 1_800_000_000_000;
    const first = request({ piTurn: 1, agentOffsetMs: 0, startedAt: start, durationMs: 200.125 });
    const next = request({ piTurn: 2, agentOffsetMs: 200.125, startedAt: start - 90, durationMs: 300.001 });
    const last = request({ piTurn: 3, agentOffsetMs: 500.126, startedAt: start + 10, status: "running" });
    observations(db, [next, last, first], false);
    const data = runMetrics(db, "run", { order: "time" });
    expect(data.model.items.map(r => r.id)).toEqual([first.id, next.id, last.id]);
    expect(data.model.items.map(r => r.concurrency)).toEqual([1, 1, 1]);
    expect(data.model.groups[0]).toMatchObject({ monotonic: 3, peakConcurrency: 1 });
    expect(data.model.items[1]).toMatchObject({ startedAt: start - 90, timelineAt: start + 200.125 });
    expect(runMetrics(db, "run", { minConcurrency: 2 }).model.matched).toBe(0);
    observations(db, [first, next, { ...last, agentOffsetMs: 401, status: "completed", durationMs: 30 }]);
    expect(runMetrics(db, "run", { minConcurrency: 2 }).model.items).toMatchObject([{ id: last.id, concurrency: 2 }]);
    observations(db, [first, { ...next, piTurn: 1, agentOffsetMs: 0 }]);
    expect(runMetrics(db, "run").model.groups[0]).toMatchObject({ monotonic: 0, peakConcurrency: 2 });
    observations(db, [first, { ...next, agentOffsetMs: 100, durationMs: 0 }]);
    expect(runMetrics(db, "run").model.groups[0]).toMatchObject({ monotonic: 2, peakConcurrency: 1 });
  } finally { db.close(); }
});

test("attempt timing remains scoped to its unit when attempt names coincide", () => {
  const db = new TraceStore(":memory:");
  try {
    for (const [unitId, ms] of [["one", 20], ["two", 70]] as const) {
      const timing = request({ piTurn: 1, agentOffsetMs: 0, answerCandidate: true, firstTextMs: ms, ttftMs: ms, durationMs: 80 });
      db.observe([observationBatch({ key: { runId: "run", unitId, attemptId: "done" },
        schemaVersion: 1, sealed: true, dropped: 0, reduced: 0, requests: [timing] })]);
      db.addOutcome("run", { task_id: unitId, attempt_id: "done", status: "completed", complete: true }, 1);
    }
    const data = runMetrics(db, "run");
    expect(data.summary.agent.finalTextMs).toMatchObject({ n: 2, p50: 20, p95: 70 });
    expect(Object.fromEntries(data.attempts.items.map(row => [row.task, row.answer?.finalTextMs]))).toEqual({ one: 20, two: 70 });
  } finally { db.close(); }
});

test("agent answer latency uses the entire sealed Pi session across retries and tools, independent of the request page", () => {
  const db = new TraceStore(":memory:");
  try {
    const first = request({ piTurn: 1, agentOffsetMs: 0, durationMs: 50, firstTextMs: 15, firstToolMs: 20, ttftMs: 15 });
    const retry = request({ piTurn: 2, agentOffsetMs: 180, status: "error", durationMs: 3 });
    const last = request({ piTurn: 3, startedAt: 980, agentOffsetMs: 280.015, retryOf: retry.id, answerCandidate: true,
      firstReasoningMs: 4, firstTextMs: 19.987, ttftMs: 4, truncated: true, durationMs: 45 });
    const session = [last, retry, first];
    observations(db, session, false);
    db.addOutcome("run", { task_id: "unit", attempt_id: "done", status: "completed", complete: true }, 1);
    expect(runMetrics(db, "run").summary.agent.finalTextMs.n).toBe(0);
    observations(db, session);
    const data = runMetrics(db, "run", { order: "ttftMs", limit: 1 });
    expect(data.model.items.map(row => row.id)).toEqual([first.id]);
    expect(data.model.items[0]?.finalTextMs).toBeUndefined();
    expect(data.summary.agent).toMatchObject({ attempts: 1, confirmed: 1, missing: 0, noText: 0, truncated: 1,
      finalTextMs: { n: 1, p50: 300.002, p95: 300.002, p99: 300.002 } });
    expect(data.attempts.items[0]?.answer).toEqual({ requestId: last.id, turn: 3, truncated: true, finalTextMs: 300.002 });
    expect(runMetrics(db, "run").model.items.find(item => item.id === last.id)?.finalTextMs).toBe(300.002);
  } finally { db.close(); }
});

test("no-text, truncated, interrupted, legacy and incomplete sessions never inherit a prior answer", () => {
  const db = new TraceStore(":memory:");
  try {
    const first = request({ piTurn: 1, agentOffsetMs: 0, durationMs: 10, firstTextMs: 0, ttftMs: 0, answerCandidate: true });
    const empty = request({ piTurn: 2, agentOffsetMs: 100, durationMs: 30, answerCandidate: true,
      firstReasoningMs: 1, ttftMs: 1, truncated: true });
    db.addOutcome("run", { task_id: "unit", attempt_id: "done", status: "completed", complete: true }, 1);
    observations(db, [first]);
    expect(runMetrics(db, "run").summary.agent.finalTextMs.p50).toBe(0);
    observations(db, [first, empty]);
    expect(runMetrics(db, "run").summary.agent).toMatchObject({ confirmed: 1, noText: 1, truncated: 1,
      finalTextMs: { n: 0, p50: null } });
    const ends = [request({ firstTextMs: 1, ttftMs: 1 }), request({ status: "interrupted", piTurn: 2, agentOffsetMs: 20 }),
      request({ piTurn: 2, agentOffsetMs: 20, firstTextMs: 1, ttftMs: 1, firstToolMs: 2 })];
    for (const end of ends) {
      observations(db, [first, end]);
      expect(runMetrics(db, "run").summary.agent).toMatchObject({ missing: 1, finalTextMs: { n: 0 } });
    }
    observations(db, [empty]);
    expect(runMetrics(db, "run").summary.agent.confirmed).toBe(0);
    db.observe([{ key: { runId: "run", unitId: "unit", attemptId: "done" },
      schemaVersion: 1, dropped: 1, reduced: 0, requests: [first], sealed: true }]);
    expect(runMetrics(db, "run").summary.agent.confirmed).toBe(0);
    expect(() => observations(db, [{ ...first, source: "relay" }])).toThrow(/Invalid model request/u);
    expect(() => observations(db, [{ ...first, firstToolMs: 1 }])).toThrow(/Invalid model request/u);
  } finally { db.close(); }
});

test("a disconnected attempt leaves a provisional gap and can be restored when the evaluator resumes", () => {
  const db = new TraceStore(":memory:");
  try {
    db.upsertRun("run");
    const live = request({ status: "running" });
    observations(db, [live], false);
    expect(runMetrics(db, "run", { status: "waiting" })).toMatchObject({
      summary: { active: 1, graded: 0, passRate: null }, model: { matched: 1 } });
    db.finishRun("run", true);
    expect(runMetrics(db, "run")).toMatchObject({ finished: true, incomplete: true,
      summary: { unconfirmed: 1, active: 0 }, model: { items: [{ status: "interrupted" }] } });
    db.resumeRun("run");
    expect(runMetrics(db, "run")).toMatchObject({ finished: false, ended: null });
    observations(db, [{ ...live, status: "completed", durationMs: 1, revision: 2 }]);
    db.finishRun("run");
    expect(runMetrics(db, "run")).toMatchObject({ incomplete: false, model: { items: [{ sealed: true, status: "completed" }] } });
  } finally { db.close(); }
});

test("the selected verdict counts once but all attempts contribute to cost and incomplete pairs stay unknown", () => {
  const db = new TraceStore(":memory:");
  try {
    db.upsertRun("before", "first", null, null, { run: { timeoutSeconds: 100 } });
    db.upsertRun("run", "now", "first", null, { selectedUnits: 3, run: { timeoutSeconds: 80 } });
    const result = { task_id: "same", assessment: "valid", status: "completed", complete: true, success: true,
      accounting_complete: true, latency_ms: 600, tokens: { totalTokens: 10 }, reward: 1, cost_usd: 0.25, attempt_id: "done" };
    db.addOutcome("before", { ...result, attempt_id: "old", success: false, reward: 0, cost_usd: null }, 1);
    db.addOutcome("before", { ...result, task_id: "different", attempt_id: "else" }, 1);
    db.addOutcome("run", result, 2);
    db.addOutcome("run", { ...result, attempt_id: "timeout", assessment: "unavailable", status: "timed-out", complete: false,
      success: null, reward: null, stage_ms: { solve: 300 }, phase_ms: { execute: 340 }, error_codes: ["TIMEOUT"] }, 1);
    db.addOutcome("run", { ...result, task_id: "other", attempt_id: "third", success: null }, 1);
    const metrics = runMetrics(db, "run");
    expect(metrics).toMatchObject({ summary: { units: 2, attempted: 3, expected: 3, valid: 2, graded: 1, passed: 1, retries: 1,
      timeouts: 1, failedCost: { value: 0.25 }, totalCost: { n: 3, value: 0.75 }, perPass: 0.75,
      tokens: { totalTokens: { value: 30 } }, errors: [{ code: "TIMEOUT", n: 1 }] },
      stages: [{ name: "solve", p95: 300 }], phases: [{ name: "execute", p95: 340 }],
      comparison: { parent: "before", common: 1, previous: 2, previousBasis: { budget: 100 },
        summary: { success: { n: 1, mean: 1 }, cost: { n: 0, mean: null } } } });
    for (const [ordinal, id] of [[1, "bad"], [3, "later"]] as const)
      expect(() => db.addOutcome("run", { ...result, attempt_id: id }, ordinal)).toThrow(/Conflicting/);
    expect(() => db.addOutcome("run", { ...result, attempt_id: "same-id" }, 2)).toThrow(/Conflicting/);
    db.addOutcome("run", { ...result, task_id: "out-of-order", attempt_id: "later", complete: false, status: "failed" }, 2);
    expect(() => db.addOutcome("run", { ...result, task_id: "out-of-order", attempt_id: "earlier" }, 1)).toThrow(/Conflicting/);
  } finally { db.close(); }
});

test("tools account only measured intervals, with separate repeat, recovery and error counts", () => {
  const step = (id: string, status: string, timed: boolean) => ({
    tool_calls: [{ function_name: "read", tool_call_id: id, arguments: { param: "private-argument" } }],
    observation: { results: [{ source_call_id: id, extra: { status, ...(timed && { timing_source: "runtime" }),
      started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:00:00.024Z" } }] },
  });
  const tools = toolStats([step("1", "failed", true), step("2", "ok", false)]);
  expect(tools).toMatchObject([{ calls: 2, completed: 2, failures: 1, repeated: 1, recovered: 1, timed: 1, durationMs: 24 }]);
  expect(JSON.stringify(tools)).not.toContain("private-argument");
  expect(combineTools([{ stats: { tools } }, { stats: { tools } }])).toMatchObject([{ durationMs: 48, maxMs: 24 }]);
});

test("inference measurements keep AISBench P90, non-streaming latency and warmup separate", () => {
  const observe = (observations: unknown) => inferenceMetrics({ steps: [
    { name: "profiling", measurement: { observations: { kind: "aisbench" } } },
    { name: "performance", measurement: { observations } },
  ] });
  expect(observe({ kind: "aisbench", groups: [{ concurrency: 4, statistics: [
    { "TTFT P90": "14.6", "TPOT SLO_P90": "1.6", "E2EL P90": 502, qps: 10, total_req: 14 }] }] }))
    .toMatchObject([{ concurrency: 4, requests: 14, ttftP90: 14.6, tpotP90: 1.6, e2eP90: 502, throughput: 10 }]);
  const [row] = observe({ version: 2, wallSeconds: 2, samples: [
    { phase: "warmup", status: "ok", choiceCount: 1, e2eMs: 10000 },
    { phase: "measure", status: "ok", choiceCount: 1, e2eMs: 300 },
    { phase: "measure", status: "error", choiceCount: 0, e2eMs: 600 },
  ] });
  expect(row).toMatchObject({ kind: "recommendation", warmup: 1, requests: 2, errors: 1, e2e: { n: 1, p90: 300 } });
  expect(row).not.toHaveProperty("ttftP90");
});
