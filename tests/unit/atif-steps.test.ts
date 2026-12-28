import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { archiveStep, clearStepOutputs, combineStepTrajectories, sumStepSolves } from "../../src/domains/harness/execution/step-evidence.js";
import { AtifRecorder } from "../../src/core/artifacts/atif.js";
import { collectAttemptAccounting } from "../../src/domains/harness/execution/attempt-accounting.js";
import { readAtif } from "../../src/core/artifacts/read-atif.js";
import { TrajectoryWriter } from "../../src/core/artifacts/trajectory.js";
import { storeRecord } from "../fixtures/results/store-fixture.js";

test("step cleanup keeps shared log mount points but removes all previous evidence", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/step-logs-"));
  try {
    const logs = join(root, "logs");
    const mounts = [join(logs, "agent"), join(logs, "verifier")];
    for (const path of [...mounts, join(logs, "artifacts")]) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "previous"), "private");
    }
    const inodes = await Promise.all(mounts.map(async path => (await stat(path)).ino));
    await clearStepOutputs(root, true);
    expect((await readdir(logs)).sort()).toEqual(["agent", "verifier"]);
    for (const [index, path] of mounts.entries()) {
      expect((await stat(path)).ino).toBe(inodes[index]);
      expect(await readdir(path)).toEqual([]);
    }
    await clearStepOutputs(root);
    expect(await readdir(logs)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("multi-step attempts keep independent documents and combine numbered steps and measured usage", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/atif-steps-"));
  const record = { ...storeRecord(), solve: null, verdict: null, steps: [] } as import("../../src/core/contracts/result.js").AttemptRecord & import("../../src/domains/harness/result.js").HarnessResult & { steps: import("../../src/domains/harness/contracts/result.js").AttemptStepResult[] };
  try {
    for (const name of ["first", "second"]) {
      const agent = join(root, "agent");
      await mkdir(agent, { recursive: true });
      const writer = new TrajectoryWriter(join(agent, "trajectory.json"), record.key);
      try {
        await writer.append("start", { solver: "test", prompt: name }, true, { name });
        await writer.append("native_event", { events_file: "session.jsonl", event_count: 1 });
        await writer.append("message", { role: "assistant", content: name, usage: { prompt_tokens: 2, completion_tokens: 1 } });
        await writer.append("usage", { inputTokens: 3, outputTokens: 1, totalTokens: 4 });
        await writer.append("end", { status: "completed", finalText: name });
      } finally { await writer.close(); }
      await writeFile(join(agent, "session.jsonl"), JSON.stringify({ name }) + "\n");
      const step = { name, solve: { finalText: name, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4,
        ...(name === "first" && { costUsd: 0.4 }) } }, verdict: null, errors: [], startedAt: record.startedAt,
        finishedAt: record.finishedAt, evidencePath: "steps/" + name };
      await archiveStep(root, record, step);
      expect((await readAtif(join(root, step.evidencePath), record.key, "agent/trajectory.json"))?.trajectory_id).toBe(record.key.attemptId + "/" + step.evidencePath);
      record.steps.push(step);
      await clearStepOutputs(root);
    }
    record.solve = sumStepSolves(record.steps);
    expect(await combineStepTrajectories(root, record)).toBe(true);
    const doc = await readAtif(root, record.key, "agent/trajectory.json");
    expect(doc?.final_metrics.total_cost_usd).toBeUndefined();
    expect((await collectAttemptAccounting(root, record)).cost).toBeNull();
    expect(doc?.extra).toMatchObject({ final_text: "second", native_events: [
      { name: "first" }, { events_file: "../steps/first/agent/session.jsonl", event_count: 1 },
      { name: "second" }, { events_file: "../steps/second/agent/session.jsonl", event_count: 1 },
    ] });
    expect(doc?.steps.filter(s => s.source === "agent").map(s => s.metrics)).toEqual([
      { prompt_tokens: 2, completion_tokens: 1 }, { prompt_tokens: 2, completion_tokens: 1 },
    ]);
    expect(doc?.steps.map(step => step.step_id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(doc?.final_metrics).toMatchObject({ total_prompt_tokens: 6, total_completion_tokens: 2, extra: { total_tokens: 8 } });
    expect(JSON.parse(await readFile(join(root, "agent/session.jsonl"), "utf8")).sessions)
      .toEqual(["steps/first/agent/session.jsonl", "steps/second/agent/session.jsonl"]);
    await rm(join(root, "steps/second/agent/session.jsonl"));
    expect(await combineStepTrajectories(root, record)).toBe(false);
    expect((await readAtif(root, record.key, "agent/trajectory.json"))?.extra.complete).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Pi response IDs deduplicate SDK messages and only confirmed reasoning zero is recorded", () => {
  const recorder = new AtifRecorder(storeRecord().key);
  const at = new Date().toISOString();
  recorder.append("start", {}, at);
  const data = { role: "assistant", responseId: "response", content: "ok",
    usage: { input: 60, cacheRead: 40, output: 10, reasoning: 0 } };
  recorder.append("message", data, at);
  recorder.append("message", data, at);
  expect(recorder.document.steps.flatMap(s => s.metrics ? [s.metrics] : [])).toEqual([
    { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 40 },
  ]);
  expect(recorder.document.final_metrics.total_cached_tokens).toBe(40);
  recorder.append("message", { ...data, responseId: "confirmed", usage: { reasoningTokens: 0, outputTokens: 1 } }, at);
  expect(recorder.document.steps.at(-1)?.metrics?.reasoning_tokens).toBe(0);
});

test.each(["\n", "\r\n", " \n", "\n\n", " changed\n"])(
  "only a single printed line ending duplicates a recorded answer (%j)", suffix => {
    const recorder = new AtifRecorder(storeRecord().key);
    const at = new Date().toISOString();
    recorder.append("start", {}, at);
    recorder.append("message", { role: "assistant", content: "done", usage: { inputTokens: 2, outputTokens: 1 } }, at);
    const finalText = `done${suffix}`;
    recorder.append("end", { status: "completed", finalText }, at);
    const answers = recorder.document.steps.filter(step => step.source === "agent");
    expect(answers.map(step => step.message)).toEqual(suffix === "\n" || suffix === "\r\n" ? ["done"] : ["done", finalText]);
    expect(answers.flatMap(step => step.metrics ? [step.metrics] : [])).toEqual([{ prompt_tokens: 2, completion_tokens: 1 }]);
    expect(recorder.document.extra.final_text).toBe(finalText);
  },
);

test("backward step timestamps raise a warning while preserving step order and accounting", async () => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const root = await mkdtemp(resolve(".scratch/atif-timing-"));
  const { key } = storeRecord();
  try {
    await mkdir(join(root, "agent"));
    const writer = new TrajectoryWriter(join(root, "agent", "trajectory.json"), key);
    const early = "2026-12-25T00:00:01.000Z", late = "2026-12-25T00:00:01.450Z";
    await writer.appendAt("start", {}, early);
    await writer.appendAt("message", { role: "assistant", content: "first" }, late);
    await writer.appendAt("message", { role: "assistant", content: "second" }, early);
    const usage = { inputTokens: 15, outputTokens: 10, totalTokens: 25 };
    await writer.append("usage", { ...usage, authoritative: true });
    await writer.append("end", { status: "completed", finalText: "second" });
    await writer.close();
    const warnings: string[] = [];
    const accounting = await collectAttemptAccounting(root, { key, solve: { usage } }, warning => warnings.push(warning.code));
    expect(warnings).toEqual(["TRAJECTORY_TIMESTAMP_REGRESSION"]);
    expect(accounting).toMatchObject({ usage, complete: true });
    const trajectory = await readAtif(root, key, "agent/trajectory.json");
    expect(trajectory?.steps.slice(1).map(s => [s.step_id, s.timestamp, s.message]))
      .toEqual([[2, late, "first"], [3, early, "second"]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
