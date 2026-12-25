import { readFile } from "node:fs/promises";
import type { AttemptKey, Usage } from "../contracts/result.js";
import { validUsage } from "../results/usage.js";
import { checkedPath } from "./artifacts.js";
import type { AtifTrajectory } from "./atif.js";

function obj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function content(value: unknown): boolean {
  return typeof value === "string" || (Array.isArray(value) && value.every(part => obj(part) &&
    ((part.type === "text" && typeof part.text === "string") ||
     (part.type === "image" && obj(part.source) && typeof part.source.path === "string" &&
      ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(String(part.source.media_type))))));
}
function timestamp(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function validStep(value: unknown, index: number): boolean {
  if (!obj(value) || value.step_id !== index + 1 || !["agent", "user", "system"].includes(String(value.source)) ||
      !timestamp(value.timestamp) || !content(value.message)) return false;
  if (value.source !== "agent" && ["tool_calls", "reasoning_content", "metrics", "model_name"].some(key => key in value)) return false;
  if (value.reasoning_content !== undefined && typeof value.reasoning_content !== "string") return false;
  if (value.metrics !== undefined && (!obj(value.metrics) || !Object.values(value.metrics).every(n => typeof n === "number" && Number.isFinite(n) && n >= 0))) return false;
  const ids = new Set<string>();
  if (value.tool_calls !== undefined && (!Array.isArray(value.tool_calls) || !value.tool_calls.every(call => {
    if (!obj(call) || typeof call.tool_call_id !== "string" || ids.has(call.tool_call_id) || typeof call.function_name !== "string" || !obj(call.arguments)) return false;
    ids.add(call.tool_call_id);
    return true;
  }))) return false;
  return value.observation === undefined || (obj(value.observation) && Array.isArray(value.observation.results) &&
    value.observation.results.every(item => obj(item) && content(item.content) && (item.source_call_id === undefined ||
      (typeof item.source_call_id === "string" && ids.has(item.source_call_id)))));
}

function nonnegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function recoveredUsage(totals: unknown): Usage | undefined {
  if (!obj(totals) || !obj(totals.extra) || totals.extra.recovered !== true || totals.extra.authoritative !== true) return;
  const { total_tokens, reasoning_tokens, cache_write_tokens, model_usage } = totals.extra;
  const usage = {
    inputTokens: totals.total_prompt_tokens ?? null, outputTokens: totals.total_completion_tokens ?? null, totalTokens: total_tokens,
    ...(totals.total_cached_tokens !== undefined && { cacheReadTokens: totals.total_cached_tokens }),
    ...(cache_write_tokens !== undefined && { cacheWriteTokens: cache_write_tokens }),
    ...(reasoning_tokens !== undefined && { reasoningTokens: reasoning_tokens }),
    ...(totals.total_cost_usd !== undefined && { costUsd: totals.total_cost_usd }),
    ...(model_usage !== undefined && { modelUsage: model_usage }),
  };
  if (validUsage(usage)) return usage;
}

function validTotals(value: unknown, steps: number): boolean {
  if (!obj(value) || value.total_steps !== steps) return false;
  const tokens = [value.total_prompt_tokens, value.total_completion_tokens, value.total_cached_tokens];
  if (tokens.some(n => n !== undefined && !nonnegativeInteger(n))) return false;
  if (value.total_cost_usd !== undefined &&
      !(typeof value.total_cost_usd === "number" && Number.isFinite(value.total_cost_usd) && value.total_cost_usd >= 0)) return false;
  return value.extra === undefined || (obj(value.extra) && nonnegativeInteger(value.extra.total_tokens) &&
    (value.extra.recovered === undefined || recoveredUsage(value) !== undefined));
}

/** Check the published Evaluator profile and attempt ownership before accepting worker evidence. */
export function assertAtif(value: unknown, key: AttemptKey): asserts value is AtifTrajectory {
  if (!obj(value) || value.schema_version !== "ATIF-v1.7" || !obj(value.agent) ||
      typeof value.agent.name !== "string" || typeof value.agent.version !== "string" || !obj(value.extra))
    throw new TypeError("Malformed ATIF trajectory header");
  const meta = value.extra;
  if (value.session_id !== key.attemptId || meta.run_id !== key.runId || meta.task_id !== key.unitId || meta.attempt_id !== key.attemptId ||
      (meta.step_path !== undefined && typeof meta.step_path !== "string") ||
      value.trajectory_id !== (meta.step_path ? key.attemptId + "/" + meta.step_path : key.attemptId))
    throw new TypeError("Unrelated ATIF trajectory");
  if (!nonnegativeInteger(meta.revision) || typeof meta.status !== "string" || typeof meta.complete !== "boolean" ||
      !timestamp(meta.started_at) || (meta.complete && (!timestamp(meta.ended_at) || meta.status === "running")))
    throw new TypeError("Invalid ATIF checkpoint metadata");
  if (!Array.isArray(value.steps) || !value.steps.length || !value.steps.every(validStep) || !validTotals(value.final_metrics, value.steps.length))
    throw new TypeError("Invalid ATIF steps or metrics");
}

export async function readAtif(root: string, key: AttemptKey, path: string): Promise<AtifTrajectory | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(await checkedPath(root, path), "utf8"));
    assertAtif(value, key);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
