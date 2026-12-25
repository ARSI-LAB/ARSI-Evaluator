import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { publicEvidencePrompt, publicEvidenceText, type HarnessPreview, type ModelRequest } from "arsi-evaluator";
import { datasetLabel, observationBatch } from "../observations.js";
import { LiveRequests } from "../live-requests.js";
import { TraceStore } from "../collector/trace-store.js";
import { runMetrics } from "../collector/run-metrics.js";
import { sanitizeSnapshot } from "../collector/snapshot-privacy.js";
import { buildSignals } from "../collector/signals.js";
import { LiveUsage } from "../collector/token-usage.js";

const key = { runId: "r", attemptId: "a", unitId: "u" };
const base = { schemaVersion: 1, key, sealed: false, dropped: 0, reduced: 0, requests: [] };
const prompt = "Create /app/filter.py";
const digest = createHash("sha256").update(prompt).digest("hex");
const preview: HarnessPreview[] = [
  { sequence: 1, kind: "stage", stage: "preparing", at: 700, benchmarkStep: null },
  { sequence: 2, kind: "input", input: { benchmarkStep: null, promptSource: "snapshot", promptDigest: digest, prompt } },
  { sequence: 3, kind: "event", event: { kind: "resource", benchmarkStep: null, name: "guide", source: "pi",
    type: "skill", scope: "user", fact: "discovered", status: "yes" } },
  { sequence: 4, kind: "stage", stage: "solving", at: 800, benchmarkStep: null },
  { sequence: 5, kind: "event", event: { kind: "resource", benchmarkStep: null, name: "guide", source: "pi",
    type: "skill", scope: "user", fact: "read", status: "yes", callId: "c" } },
  { sequence: 6, kind: "stage", stage: "verifying", at: 900, benchmarkStep: null },
];

test("only a safe dataset label is copied from the source lock for live and imported panels", () => {
  const dataset = "terminal-bench@4.0.0";
  expect(datasetLabel({ metadata: { dataset, path: "/home/private", tests: "hidden" } })).toBe(dataset);
  for (const value of ["../private", "/private", "sk-private-value", "name?token=secret", ["hidden"], null])
    expect(datasetLabel({ metadata: { dataset: value } })).toBeUndefined();
  const db = new TraceStore(":memory:");
  try {
    db.upsertRun("r", null, null, null, { dataset, model: "m", executor: "simpleagent", benchmark: "harbor", secret: "PRIVATE" });
    const metrics = runMetrics(db, "r");
    expect(metrics).toMatchObject({ modelName: "m", dataset, executor: "simpleagent", benchmark: "harbor" });
    expect(JSON.stringify(metrics)).not.toContain("PRIVATE");
  } finally { db.close(); }
});

test("previews are idempotent, independent of grading, ordered by sequence and replaced by committed evidence", async () => {
  const db = new TraceStore(":memory:");
  try {
    const read = () => db.harnessEvidence("r", "u", "a");
    const batch = observationBatch({ ...base, previews: preview.slice(2) });
    db.observe([batch]);
    expect(read()).toMatchObject({ live: true, stage: "verifying", missed: 2 });
    const rev = db.changeToken();
    expect(db.observe([batch]).size).toBe(0);
    expect(db.changeToken()).toBe(rev);
    const queue = new LiveRequests(async batches => { db.observe(batches.map(observationBatch)); }, () => {});
    for (const event of preview) queue.put(key, undefined, event);
    await queue.flush();
    expect(db.attemptLabels("r")).toEqual([{ task_id: "u", attempt_id: "a", selected: false, live: true, stage: "verifying",
      skills: ["guide"], revision: 6 }]);
    expect(JSON.stringify(db.attemptLabels("r"))).not.toContain(prompt);
    expect(db.listOutcomes("r")).toEqual([]);
    expect(read()).toMatchObject({ live: true, missed: 0, stage: "verifying", task: { inputs: [{ prompt }] },
      resources: { items: [{ name: "guide", facts: { discovered: "yes", read: "yes", loaded: "unknown" },
        counts: { read: 1 }, events: [0, 1] }] } });
    expect(db.harnessEvidence("r", "another", "a")).toBeNull();
    expect(db.attemptLabels("r", true)[0]?.harness).toEqual(read());
    db.addOutcome("r", { task_id: "u", attempt_id: "a", success: true, reward: 1, complete: true,
      harness: { outcome: "passed", task: { inputs: [{ prompt }] } } }, 1);
    db.observe([batch]);
    expect(read()).toEqual({ outcome: "passed", task: { inputs: [{ prompt }] } });
    expect(db.attemptLabels("r")).toHaveLength(1);
    expect(db.attemptLabels("r")[0]).toMatchObject({ outcome: "passed", selected: true });
    db.deleteEpoch("r");
    expect(read()).toBeNull();
  } finally { db.close(); }
});

test("previews cannot carry raw messages, verdicts, unknown fields, hidden answers or unsafe paths", () => {
  const send = (item: unknown) => observationBatch({ ...base, previews: [item] });
  for (const field of ["answer", "verification", "authorization", "success", "raw", "status"])
    expect(() => send({ ...preview[0], [field]: true })).toThrow();
  for (const item of [
    { ...preview[0], stage: "passed" }, { ...preview[0], sequence: 0 }, { ...preview[0], sequence: 5000 },
    { ...preview[1], input: { benchmarkStep: null, promptSource: "snapshot", promptDigest: digest, prompt: "changed" } },
    { ...preview[2], event: { kind: "context", source: "pi", fact: "compaction", benchmarkStep: null,
      compaction: { trigger: "manual", status: "completed", summary: "PRIVATE" } } },
  ]) expect(() => send(item)).toThrow();
  expect(() => observationBatch({ ...base, sealed: true, previews: preview })).toThrow();
  const raw = "<!-- harbor-canary GUID " + randomUUID() + " -->\n" + prompt;
  expect(publicEvidencePrompt(raw)).toBe(prompt);
  expect(publicEvidenceText(prompt)).toBe("Create [path]");
  for (const path of ["/home/user/file", "/app/../other.py", "/app/private.py", "/app/.env",
    "/app/tests.py", "/app/token.py", "/app/keys.py", "/app/secret.py", "/app/users/note.py", "/tests/test.py"])
    expect(publicEvidencePrompt(path)).toBe("[path]");
  expect(publicEvidencePrompt("key=sk-do-not-display")).not.toContain("sk-do");
});

test("only attempt timing and designated public prompts survive the privacy pass", () => {
  const safe = { requestId: randomUUID(), turn: 9, truncated: false, finalTextMs: 0 };
  const answer = { ...safe, text: "PRIVATE" };
  const result = sanitizeSnapshot({ answer, prompt, "observations.attempts.items": [{ answer }],
    observations: { attempts: { items: [{ answer }, { answer: { ...safe, finalTextMs: -1 } },
      { answer: { ...safe, requestId: "PRIVATE" } }, { answer: { ...safe, finalTextMs: null } }] } },
    rewards: [{ harness: { task: { inputs: [{ prompt, answer }] } } }] });
  expect(result).toMatchObject({ observations: { attempts: { items: [{ answer: safe }, {}, {}, { answer: { finalTextMs: null } }] } },
    prompt: "Create [path]", rewards: [{ harness: { task: { inputs: [{ prompt }] } } }] });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(JSON.stringify(result).match(/"requestId"/gu)).toHaveLength(2);
});

function completed(patch: Partial<ModelRequest>): ModelRequest {
  return { id: randomUUID(), revision: 1, source: "pi", startedAt: 100, stream: "events", status: "completed", ...patch };
}

test("live token estimates include known zero, pair cached counts, ignore filters and disappear on commit", () => {
  const db = new TraceStore(":memory:");
  try {
    const rows = [completed({ inputTokens: 100, outputTokens: 0, cachedTokens: 60 }),
      completed({ inputTokens: 200, outputTokens: 10 }), completed({ status: "running" })];
    db.observe([observationBatch({ ...base, requests: rows })]);
    const metrics = () => runMetrics(db, "r", { task: "no-match" }).summary;
    expect(metrics().liveUsage).toMatchObject({ attempts: 1, pairs: 2, inputTokens: 300, outputTokens: 10,
      totalTokens: 310, cachedTokens: 60, cacheInput: 100, cacheSamples: 1, cacheHitRate: 0.6 });
    expect(metrics().tokens.totalTokens?.value).toBeNull();
    db.addOutcome("r", { task_id: "u", attempt_id: "a", complete: true,
      tokens: { inputTokens: 380, outputTokens: 20, totalTokens: 400, cacheReadTokens: 0 } }, 1);
    expect(metrics().liveUsage.totalTokens).toBeNull();
    expect(metrics().tokens.totalTokens?.value).toBe(400);
    expect(metrics().cache.cacheHitRate).toBe(0);
    const live = new LiveUsage();
    live.trajectory("a", { stepUsage: { samples: 1, pairs: 1, inputTokens: 90, outputTokens: 10,
      cachedTokens: 0, cacheInput: 0, cacheSamples: 0 } });
    expect(live.summary()).toMatchObject({ totalTokens: 100, cacheHitRate: null });
    live.observe("a", completed({ inputTokens: 140, outputTokens: 10 }));
    live.observe("a", completed({ source: "relay", inputTokens: 165, outputTokens: 10 }));
    expect(live.summary().totalTokens).toBe(175);
    live.trajectory("a", { completed: true, usage: { inputTokens: 170, outputTokens: 30 } });
    expect(live.summary().totalTokens).toBe(200);
  } finally { db.close(); }
});

test("a failed stream without usage remains in request coverage even if the ATIF steps are complete", () => {
  const live = new LiveUsage();
  for (let i = 0; i < 7; i++) live.observe("a", completed({ inputTokens: 20, outputTokens: 10, cachedTokens: 5 }));
  live.observe("a", completed({ status: "error" }));
  live.observe("a", completed({ status: "running" }));
  live.trajectory("a", { stepUsage: { samples: 7, pairs: 7, inputTokens: 140, outputTokens: 70,
    cachedTokens: 35, cacheInput: 140, cacheSamples: 7 } });
  expect(live.summary()).toMatchObject({ requestSamples: 8, requestPairs: 7, samples: 8, pairs: 7,
    sources: { pi: 1 }, cacheSamples: 7, totalTokens: 210, cacheHitRate: 0.25 });
  live.trajectory("a", { completed: true, usage: { inputTokens: 140, outputTokens: 70 } });
  expect(live.summary()).toMatchObject({ requestSamples: 8, requestPairs: 7, sources: { trajectory: 1 }, totalTokens: 210 });
});

test("single-task feedback reports observed generation gaps without prescribing server capacity", () => {
  const result = buildSignals([], [{ task_id: "u", attempt_id: "a", latency_ms: 600000, stage_ms: { solve: 500000, verify: 50000 } }],
    { tasks: 1, latency_samples: 1, p95_latency_ms: 600000, steps_mean: 77 }, "zh",
    [{ task: "u", attempt: "a", request: completed({ durationMs: 465000, ttftMs: 644, maxGapMs: 146000,
      status: "error", lastOutputMs: 165000 }) }]);
  expect(result).toMatchObject([{ category: "latency", severity: "low", evidence: {
    tasks: 1, solve_ms: 500000, verify_ms: 50000, longest_request_ms: 465000, ttft_ms: 644, after_first_ms: 464356,
    max_gap_ms: 146000, after_last_output_ms: 300000, request_status: "error" } }]);
  expect(JSON.stringify(result)).not.toMatch(/prefill|扩容|并行化|无效探索|\[path\]/u);
});
