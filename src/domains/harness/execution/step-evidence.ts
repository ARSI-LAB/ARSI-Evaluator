import { sumDetails, sumModels } from "../../../core/results/usage.js";
import { tokenMeters, meterValue } from "../../../core/results/meters.js";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AttemptRecord, Usage } from "../../../core/contracts/result.js";
import type { AttemptStepResult, SolveResult } from "../contracts/result.js";
import { collectAttemptAccounting } from "./attempt-accounting.js";
import { newTrajectory } from "../../../core/artifacts/atif.js";
import { publishTrajectory } from "../../../core/artifacts/trajectory.js";
import { readAtif } from "../../../core/artifacts/read-atif.js";
import { identifyStep } from "../../../core/artifacts/step-evidence.js";
import { checkedPath } from "../../../core/artifacts/artifacts.js";

const stepDirectories = ["agent", "verifier", "logs", "artifacts", "collect"];

export async function archiveStep(root: string, record: Pick<AttemptRecord, "key" | "startedAt"> & { steps?: AttemptStepResult[]; solve: SolveResult | null }, step: AttemptStepResult): Promise<void> {
  const target = join(root, step.evidencePath);
  await mkdir(target, { recursive: true });
  {
    const present = new Set(await readdir(root));
    for (const name of stepDirectories) if (present.has(name)) await cp(join(root, name), join(target, name), { recursive: true, dereference: false });
    await identifyStep(root, step.evidencePath, record.key, "agent/trajectory.json");
  }
  step.accounting = tokenMeters(await collectAttemptAccounting(target, { key: record.key, solve: step.solve }));
  await writeFile(join(target, "result.json"), JSON.stringify(step, null, 2) + "\n");
}

export async function clearStepOutputs(root: string, sharedLogs = false): Promise<void> {
  const present = new Set(await readdir(root));
  for (const name of stepDirectories) if (present.has(name)) {
    const directory = await checkedPath(root, name);
    for (const child of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, child.name);
      // Docker mounts /logs and both phase directories. Unlinking a nested
      // mount point makes it unreachable when the same container resumes.
      if (sharedLogs && name === "logs" && child.isDirectory() && (child.name === "agent" || child.name === "verifier")) {
        for (const file of await readdir(path)) await rm(join(path, file), { recursive: true, force: true });
      } else await rm(path, { recursive: true, force: true });
    }
  }
}

export function sumStepSolves(steps: AttemptStepResult[]): SolveResult | null {
  const solved = steps.flatMap(step => step.solve ? [step.solve] : []);
  if (!solved.length) return null;
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const known = steps.flatMap(step => {
      const value = meterValue(step.accounting, key) ?? step.solve?.usage[key];
      return value == null ? [] : [value];
    });
    usage[key] = known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  }
  const rows = steps.flatMap(step => {
    if (!step.accounting) return step.solve?.usage ?? [];
    return [{
      inputTokens: meterValue(step.accounting, "inputTokens"),
      outputTokens: meterValue(step.accounting, "outputTokens"),
      totalTokens: meterValue(step.accounting, "totalTokens"),
      cacheReadTokens: meterValue(step.accounting, "cacheReadTokens"),
      cacheWriteTokens: meterValue(step.accounting, "cacheWriteTokens"),
      reasoningTokens: meterValue(step.accounting, "reasoningTokens"),
      costUsd: meterValue(step.accounting, "cost", "USD"),
      ...(step.accounting.modelUsage && { modelUsage: step.accounting.modelUsage }),
    }];
  });
  if (rows.length === steps.length) Object.assign(usage, sumDetails(rows));
  const models = sumModels(rows);
  if (models) usage.modelUsage = models;
  const incomplete = steps.some(step => {
    if (!step.solve || step.accounting?.complete === false) return true;
    return (["inputTokens", "outputTokens", "totalTokens"] as const).some(key => {
      if (!step.accounting) return step.solve?.usage[key] == null;
      const meter = step.accounting.observations.find(m =>
        m.id === key && m.source === "executor" && m.unit === "token" && !m.stage);
      return !meter?.complete || meter.value === null;
    });
  });
  const measured = steps.some(step => step.accounting !== undefined) || solved.some(({ observations }) =>
    observations && typeof observations === "object" && !Array.isArray(observations) && observations.tokenAccounting);
  const observations = { ...(incomplete && { incomplete: true }),
    ...(measured && { tokenAccounting: { source: "steps", complete: !incomplete } }) };
  return { finalText: solved.at(-1)!.finalText, usage, ...((incomplete || measured) && { observations }) };
}

/** Preserve raw per-step evidence and expose one valid trajectory to offline consumers. */
export async function combineStepTrajectories(root: string, record: Pick<AttemptRecord, "key" | "startedAt"> & { steps?: AttemptStepResult[]; solve: SolveResult | null }): Promise<boolean> {
  const steps = record.steps ?? [];
  await mkdir(join(root, "agent"), { recursive: true });
  const doc = newTrajectory(record.key, "evaluator");
  doc.extra.started_at = record.startedAt;
  let complete = steps.length > 0;
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  const cost = record.solve?.usage.costUsd;
  for (const step of steps) {
    const stepRoot = join(root, step.evidencePath);
    let child;
    try {
      child = await readAtif(stepRoot, record.key, "agent/trajectory.json");
      await checkedPath(stepRoot, "agent/session.jsonl");
    } catch { complete = false; }
    doc.extra.revision += child?.extra.revision ?? 0;
    if (child?.extra.native_events) {
      const events = doc.extra.native_events ??= [];
      for (const event of child.extra.native_events) {
        // Session references in the child are relative to its own trajectory.
        if (event && typeof event === "object" && !Array.isArray(event) &&
          event.events_file === "session.jsonl" && typeof event.event_count === "number") {
          events.push({ ...event, events_file: "../" + step.evidencePath + "/agent/session.jsonl" });
        } else events.push(event);
      }
    }
    if (child?.final_metrics.total_cached_tokens !== undefined)
      doc.final_metrics.total_cached_tokens = (doc.final_metrics.total_cached_tokens ?? 0) + child.final_metrics.total_cached_tokens;
    if (!child?.extra.complete) complete = false;
    for (const entry of child?.steps ?? []) {
      for (const content of [entry.message, ...(entry.observation?.results.map(result => result.content) ?? [])]) {
        if (Array.isArray(content)) for (const part of content) if (part.type === "image")
          part.source.path = "../" + step.evidencePath + "/agent/" + part.source.path;
      }
      doc.steps.push({ ...entry, step_id: doc.steps.length + 1, extra: { ...entry.extra, evaluation_step: step.name } });
    }
    for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
      const value = meterValue(step.accounting, key);
      if (value != null) usage[key] = (usage[key] ?? 0) + value;
    }
  }
  if (!doc.steps.length) doc.steps.push({ step_id: 1, source: "system", timestamp: record.startedAt, message: "No step evidence collected" });
  doc.final_metrics = { ...doc.final_metrics, total_steps: doc.steps.length, ...(usage.inputTokens !== null && { total_prompt_tokens: usage.inputTokens }),
    ...(usage.outputTokens !== null && { total_completion_tokens: usage.outputTokens }), ...(cost != null && { total_cost_usd: cost }),
    ...(usage.totalTokens !== null && { extra: { total_tokens: usage.totalTokens, authoritative: true } }) };
  if (record.solve) doc.extra.final_text = record.solve.finalText;
  doc.extra.complete = complete;
  doc.extra.status = complete ? "completed" : "partial";
  doc.extra.ended_at = steps.at(-1)?.finishedAt ?? new Date().toISOString();
  doc.extra.revision++;
  await publishTrajectory(join(root, "agent/trajectory.json"), doc);
  // This is an index, not a synthetic native Pi session. Original sessions stay per step.
  if (complete) await writeFile(join(root, "agent/session.jsonl"), JSON.stringify({ type: "step-session-index",
    sessions: steps.map(step => `${step.evidencePath}/agent/session.jsonl`) }) + "\n");
  return complete;
}
