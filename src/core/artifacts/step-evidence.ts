import { createReadStream } from "node:fs";
import { cp, mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { AttemptKey, AttemptRecord, AttemptStepResult, SolveResult, Usage } from "../contracts/result.js";
import { collectAttemptAccounting } from "../results/attempt-accounting.js";
import { AtifRecorder, newTrajectory } from "./atif.js";
import { publishTrajectory } from "./trajectory.js";
import { readAtif } from "./read-atif.js";
import type { JsonValue } from "../contracts/task.js";
import { readTrajectoryPrefix } from "./trajectory-recovery.js";
import { checkedPath } from "./artifacts.js";
import { trajectoryType } from "../results/record-validation.js";

const directories = ["agent", "verifier", "logs", "artifacts", "collect"];

async function identifyStep(root: string, stepPath: string, key: AttemptKey): Promise<void> {
  const target = join(root, stepPath);
  const doc = await readAtif(target, key);
  if (!doc) return;
  doc.trajectory_id = key.attemptId + "/" + stepPath;
  doc.extra.step_path = stepPath;
  await publishTrajectory(join(target, "agent/trajectory.json"), doc);
}

/** Drain writable mounts after a pass without replacing the mount-point directory. */
export async function fileMeasurementEvidence(root: string, phase: string, key: AttemptKey): Promise<void> {
  const present = new Set(await readdir(root));
  for (const name of directories) {
    if (!present.has(name)) continue;
    const source = await checkedPath(root, name);
    const children = await readdir(source);
    if (!children.length) continue;
    await mkdir(join(root, phase), { recursive: true });
    await checkedPath(root, phase);
    const destination = join(root, phase, name);
    await mkdir(destination, { recursive: true });
    await checkedPath(root, phase + "/" + name);
    for (const child of children) await rename(join(source, child), join(destination, child));
  }
  await identifyStep(root, phase, key);
}

export async function pruneEmptyDirectories(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    await pruneEmptyDirectories(path);
    if (!(await readdir(path)).length) await rmdir(path);
  }
}

export async function archiveStep(root: string, record: AttemptRecord, step: AttemptStepResult): Promise<void> {
  const target = join(root, step.evidencePath);
  await mkdir(target, { recursive: true });
  const point = step.evidencePath === step.name;
  if (point) await fileMeasurementEvidence(root, step.name, record.key);
  else {
    const present = new Set(await readdir(root));
    for (const name of directories) if (present.has(name)) await cp(join(root, name), join(target, name), { recursive: true, dereference: false });
    await identifyStep(root, step.evidencePath, record.key);
  }
  const accounting: Pick<AttemptRecord, "key" | "solve" | "accounting"> = { key: record.key, solve: step.solve };
  await collectAttemptAccounting(target, accounting);
  if (accounting.accounting) step.accounting = accounting.accounting;
  if (!point) await writeFile(join(target, "result.json"), JSON.stringify(step, null, 2) + "\n");
}

export async function clearStepOutputs(root: string): Promise<void> {
  const present = new Set(await readdir(root));
  for (const name of directories) if (present.has(name)) {
    // Keep bind-mounted directory inodes; only remove their contents.
    for (const child of await readdir(join(root, name))) await rm(join(root, name, child), { recursive: true, force: true });
  }
}

export function sumStepSolves(steps: AttemptStepResult[]): SolveResult | null {
  const solved = steps.flatMap(step => step.solve ? [step.solve] : []);
  if (!solved.length) return null;
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const known = solved.flatMap(solve => solve.usage[key] === null ? [] : [solve.usage[key]]);
    usage[key] = known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  }
  const incomplete = steps.some(step => !step.solve || step.accounting?.complete === false);
  return { finalText: solved.at(-1)!.finalText, usage, ...(incomplete ? { observations: { incomplete: true } } : {}) };
}

/** Preserve raw per-step evidence and expose one valid trajectory to offline consumers. */
export async function combineStepTrajectories(root: string, record: AttemptRecord): Promise<boolean> {
  const steps = record.steps ?? [];
  await mkdir(join(root, "agent"), { recursive: true });
  const doc = newTrajectory(record.key, "evaluator");
  doc.extra.started_at = record.startedAt;
  let complete = steps.length > 0;
  const usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
  let cost: number | null = null;
  for (const step of steps) {
    const stepRoot = join(root, step.evidencePath);
    let child;
    try {
      child = await readAtif(stepRoot, record.key);
      if (!child) {
        // Older external solvers still provide JSONL for individual steps.
        const recorder = new AtifRecorder(record.key);
        child = recorder.document;
        const input = createReadStream(await checkedPath(stepRoot, "agent/trajectory.jsonl"), { encoding: "utf8" });
        const lines = createInterface({ input, crlfDelay: Infinity });
        let ordinal = 0;
        try {
          for await (const line of lines) {
            const event = JSON.parse(line) as { data: JsonValue; at: string };
            recorder.append(trajectoryType(event, record.key, ++ordinal), event.data, event.at);
          }
        } finally { lines.close(); input.destroy(); }
        if ((await readTrajectoryPrefix(stepRoot, record.key)).state !== "complete") complete = false;
      }
      await checkedPath(stepRoot, "agent/session.jsonl");
    } catch { complete = false; }
    doc.extra.revision += child?.extra.revision ?? 0;
    if (child?.extra.native_events) {
      const events = doc.extra.native_events ??= [];
      for (const event of child.extra.native_events) events.push(event);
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
      const value = step.accounting?.usage[key];
      if (value != null) usage[key] = (usage[key] ?? 0) + value;
    }
    const price = step.accounting?.cost;
    if (price != null) cost = (cost ?? 0) + price;
  }
  if (!doc.steps.length) doc.steps.push({ step_id: 1, source: "system", timestamp: record.startedAt, message: "No step evidence collected" });
  doc.final_metrics = { ...doc.final_metrics, total_steps: doc.steps.length, ...(usage.inputTokens !== null && { total_prompt_tokens: usage.inputTokens }),
    ...(usage.outputTokens !== null && { total_completion_tokens: usage.outputTokens }), ...(cost !== null && { total_cost_usd: cost }),
    ...(usage.totalTokens !== null && { extra: { total_tokens: usage.totalTokens } }) };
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
