import type { AttemptKey, Usage } from "../contracts/result.js";
import { validModels } from "../results/usage.js";
import type { JsonValue } from "../contracts/task.js";

type Fields = Record<string, JsonValue>;
type Part = { type: "text"; text: string } | { type: "image"; source: { media_type: string; path: string } };
type Message = string | Part[];
type Call = { tool_call_id: string; function_name: string; arguments: Fields };
type Observation = { source_call_id?: string; content: Message; extra?: Fields };
export type AtifStep = {
  step_id: number; source: "system" | "user" | "agent"; timestamp: string; message: Message;
  reasoning_content?: string; tool_calls?: Call[]; observation?: { results: Observation[] };
  metrics?: Record<string, number>; extra?: Fields;
};
export type AtifTrajectory = {
  schema_version: "ATIF-v1.7"; session_id: string; trajectory_id: string;
  agent: { name: string; version: string; model_name?: string };
  steps: AtifStep[];
  final_metrics: { total_steps: number; total_prompt_tokens?: number; total_completion_tokens?: number;
    total_cached_tokens?: number; total_cost_usd?: number; extra?: { total_tokens: number; authoritative?: boolean;
      recovered?: boolean; reasoning_tokens?: number; cache_write_tokens?: number; model_usage?: NonNullable<Usage["modelUsage"]> } };
  extra: { run_id: string; task_id: string; attempt_id: string; complete: boolean; status: string;
    revision: number; native_events?: JsonValue[]; step_path?: string; started_at?: string; ended_at?: string; final_text?: string };
};

function fields(value: JsonValue | undefined): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function string(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function count(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
// OpenAI and normalized camelCase inputs already include cached tokens.
// Pi and Anthropic report uncached input and cache reads/writes separately.
function messageMetrics(raw: Fields): Record<string, number> {
  // Pi initializes an all-zero usage object even when a provider omits usage.
  if (raw.totalTokens === 0 && raw.input === 0 && raw.output === 0 && !raw.cacheRead && !raw.cacheWrite) return {};
  const metrics: Record<string, number> = {};
  const cached = count(raw.cacheRead ?? raw.cache_read_input_tokens ?? raw.cacheReadTokens ??
    raw.cachedReadTokens ?? raw.prompt_cache_hit_tokens ?? fields(raw.prompt_tokens_details ?? raw.input_tokens_details).cached_tokens ?? raw.cached_input_tokens ?? raw.cached_tokens);
  const inclusive = count(raw.inputTokens ?? raw.prompt_tokens ??
    (raw.input_tokens_details !== undefined || raw.cached_input_tokens !== undefined ? raw.input_tokens : undefined));
  const uncached = count(raw.input ?? raw.input_tokens);
  const written = count(raw.cacheWrite ?? raw.cache_creation_input_tokens);
  const input = inclusive ?? (uncached === undefined ? undefined : count(uncached + (cached ?? 0) + (written ?? 0)));
  const output = count(raw.output ?? raw.output_tokens ?? raw.outputTokens ?? raw.completion_tokens);
  if (input !== undefined) metrics.prompt_tokens = input;
  if (output !== undefined) metrics.completion_tokens = output;
  // Pi defaults both cache fields to zero when the upstream omits them.
  // Only the raw provider response can confirm an explicit zero in that case.
  if (cached !== undefined && raw.cacheRead !== 0) metrics.cached_tokens = cached;
  const details = fields(raw.completion_tokens_details ?? raw.output_tokens_details);
  // The Pi SDK supplies reasoning=0 even when the provider omitted the field.
  const reasoning = count(raw.reasoningTokens ?? (raw.reasoning === 0 ? undefined : raw.reasoning) ??
    raw.reasoning_tokens ?? raw.reasoning_output_tokens ??
    details.reasoning_tokens ?? details.thinking_tokens);
  if (reasoning !== undefined && (output === undefined || reasoning <= output)) metrics.reasoning_tokens = reasoning;
  const creation = written ?? count(raw.cacheWriteTokens ?? fields(raw.prompt_tokens_details ?? raw.input_tokens_details).cache_write_tokens);
  if (creation !== undefined && raw.cacheWrite !== 0) metrics.cache_write_tokens = creation;
  const cost = raw.costUsd ?? raw.cost_usd ?? fields(raw.cost).total;
  // Pi initializes cost to zero even when its model has no price table.
  if (typeof cost === "number" && Number.isFinite(cost) && (cost > 0 || raw.costUsd === 0 || raw.cost_usd === 0))
    metrics.cost_usd = cost;
  return metrics;
}

function message(value: JsonValue | undefined): Message {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return value == null ? "" : JSON.stringify(value);
  const parts: Part[] = [];
  for (const block of value.map(fields)) {
    if (block.type === "text" && typeof block.text === "string") parts.push({ type: "text", text: block.text });
    const mime = string(block.mimeType ?? block.mediaType);
    if (block.type === "image" && typeof block.artifact === "string") {
      const path = block.artifact.replace(/^artifact:(media\/[a-f0-9]{64}) \(image\/[^)]+\)$/, "$1");
      if (mime && ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime))
        parts.push({ type: "image", source: { media_type: mime, path } });
      else parts.push({ type: "text", text: block.artifact });
    }
  }
  return parts.some(part => part.type === "image") ? parts : parts.map(part => part.type === "text" ? part.text : "").join("\n");
}
function toolOutput(value: JsonValue | undefined): Message {
  const raw = fields(value).content ?? value;
  return Array.isArray(raw) && !raw.some(block => ["text", "image"].includes(String(fields(block).type)))
    ? JSON.stringify(raw) : message(raw);
}
function args(value: JsonValue | undefined): Fields {
  if (typeof value === "string") {
    try { const parsed: JsonValue = JSON.parse(value); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; }
    catch { /* Some tools accept a single plain-text argument. */ }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : value == null ? {} : { value };
}

export function newTrajectory(key: AttemptKey, name = "evaluator"): AtifTrajectory {
  return { schema_version: "ATIF-v1.7", session_id: key.attemptId, trajectory_id: key.attemptId,
    agent: { name, version: "unknown" }, steps: [], final_metrics: { total_steps: 0 },
    extra: { run_id: key.runId, task_id: key.unitId, attempt_id: key.attemptId, status: "running", complete: false, revision: 0 } };
}

/** Fold runtime notifications directly into the currently published ATIF conversation. */
export class AtifRecorder {
  readonly document: AtifTrajectory;
  private readonly calls = new Map<string, AtifStep>();
  private readonly completedCalls = new Map<string, Observation>();
  private readonly meteredMessages = new Map<string, AtifStep>();
  private readonly messageParts = new Map<string, AtifStep>();
  private stepCacheReads: number | undefined;
  private solveCacheReads: number | undefined;
  private roundStart: number | undefined;
  private finalUsage: Fields | undefined;
  private assistantStarted: string | undefined;
  private streamingStep: AtifStep | undefined;
  private readonly toolStarted = new Map<string, { at: string; measured: boolean }>();

  constructor(key: AttemptKey, name?: string) {
    this.document = newTrajectory(key, name);
  }

  private fragment(kind: "text" | "thinking", text: string, at: string): void {
    const step = this.streamingStep ??= this.step("agent", "", this.assistantStarted ?? at);
    if (kind === "thinking") step.reasoning_content = (step.reasoning_content ?? "") + text;
    else step.message = String(step.message) + text;
  }


  private step(source: AtifStep["source"], content: Message, at: string, extra?: Fields): AtifStep {
    const steps = this.document.steps;
    const step: AtifStep = { step_id: steps.length + 1, source, timestamp: at, message: content, ...(extra && { extra }) };
    steps.push(step);
    this.document.final_metrics.total_steps = steps.length;
    return step;
  }
  private call(data: Fields, at: string, owner?: AtifStep, measured = false): AtifStep {
    const id = string(data.callId ?? data.id ?? data.tool_call_id) ?? `call-${this.document.extra.revision}-${this.calls.size + 1}`;
    if (!owner && !this.toolStarted.has(id)) this.toolStarted.set(id, { at, measured });
    const found = this.calls.get(id);
    if (found) {
      const call = found.tool_calls?.find(entry => entry.tool_call_id === id);
      const input = data.arguments ?? data.input ?? data.args;
      if (call && input !== undefined) {
        const updated = args(input);
        if (Object.keys(updated).length || !Object.keys(call.arguments).length) call.arguments = updated;
      }
      return found;
    }
    this.completedCalls.delete(id);
    const step = owner ?? this.streamingStep ?? this.step("agent", "", at);
    if (!owner && this.roundStart !== undefined) this.streamingStep = step;
    (step.tool_calls ??= []).push({ tool_call_id: id, function_name: string(data.name ?? data.tool) ?? "unknown",
      arguments: args(data.arguments ?? data.input ?? data.args) });
    this.calls.set(id, step);
    return step;
  }
  private result(data: Fields, at: string, measured = false): void {
    this.streamingStep = undefined;
    const id = string(data.callId ?? data.id ?? data.toolCallId ?? data.tool_call_id ?? data.tool_use_id);
    const owner = id && this.calls.get(id);
    // Some runtimes deliver both a tool completion and a message containing the same result.
    if (id && !owner && this.completedCalls.has(id)) return;
    const step = owner || this.step("system", "Tool result", at);
    const content = toolOutput(data.result ?? data.content);
    const { result: _result, content: _content, timing_source: _timingSource, ...metadata } = data;
    const results = (step.observation ??= { results: [] }).results;
    const start = id ? this.toolStarted.get(id) : undefined;
    const observation: Observation = { ...(owner && id ? { source_call_id: id } : {}), content,
      extra: { ...metadata, ...(start && { started_at: start.at }), ended_at: at,
        ...(start?.measured && measured && { timing_source: "runtime" }) } };
    results.push(observation);
    if (owner && id) {
      this.calls.delete(id);
      this.toolStarted.delete(id);
      this.completedCalls.set(id, observation);
    }
    if ((metadata.status === "error" || metadata.isError === true) && owner) {
      owner.extra = { ...owner.extra, invocation: { ...fields(owner.extra?.invocation), status: "error" } };
    }
  }
  private chat(data: Fields, at: string): void {
    if (data.role === "toolResult" || data.role === "tool") { this.result(data, at); return; }
    const blocks = Array.isArray(data.content) ? data.content.map(fields) : [];
    for (const block of blocks.filter(block => block.type === "tool_result")) this.result(block, at);
    const content = message(data.content);
    const agent = data.role === "assistant";
    if (!agent && content === "" && blocks.some(block => block.type === "tool_result")) return;
    const step = this.step(agent ? "agent" : data.role === "system" ? "system" : "user", content, agent ? this.assistantStarted ?? at : at);
    if (!agent) return;
    this.assistantStarted = undefined;
    const thinking = blocks.flatMap(block => typeof block.thinking === "string" ? [block.thinking] : []);
    if (thinking.length) step.reasoning_content = thinking.join("\n");
    else if (typeof data.reasoning_content === "string") step.reasoning_content = data.reasoning_content;
    if (Array.isArray(data.tool_calls)) for (const tool of data.tool_calls.map(fields)) {
      const fn = fields(tool.function);
      this.call({ ...tool, ...(fn.name !== undefined && { name: fn.name }),
        ...(fn.arguments !== undefined && { arguments: fn.arguments }) }, at, step);
    }
    for (const block of blocks.filter(block => block.type === "toolCall" || block.type === "tool_use")) this.call(block, at, step);
    step.extra = { ancestry: { function_id: String(step.step_id), function_name: "llm.call" },
      invocation: { start_timestamp: Date.parse(step.timestamp) / 1000, end_timestamp: Date.parse(at) / 1000,
        status: data.stopReason === "error" || data.stopReason === "aborted" ? "error" : "ok" },
      ...(data.observations !== undefined && { observations: data.observations }) };
    if (typeof data.model === "string") this.document.agent.model_name ??= data.model;
    const id = string(data.responseId) ?? string(data.id);
    if (data.deferUsage && id) this.meteredMessages.set(id, step);
    else this.measure(step, fields(data.usage), id);
  }

  private measure(step: AtifStep, usage: Fields, id?: string): void {
    const metrics = messageMetrics(usage);
    if (!Object.keys(metrics).length) return;
    const totals = this.document.final_metrics;
    // Several native messages can describe blocks of the same response.
    // Retain their content but put the latest usage on only one step.
    if (id) {
      const previous = this.meteredMessages.get(id);
      if (previous?.metrics) {
        // A final delta may update only the output count. Keep the other
        // known fields for this same response without summing snapshots.
        for (const [key, value] of Object.entries(previous.metrics)) metrics[key] ??= value;
        const cached = previous.metrics.cached_tokens;
        if (cached !== undefined && this.stepCacheReads !== undefined) this.stepCacheReads -= cached;
        delete previous.metrics;
      }
      this.meteredMessages.set(id, step);
    }
    step.metrics = metrics;
    if (metrics.cached_tokens !== undefined) {
      this.stepCacheReads = (this.stepCacheReads ?? 0) + metrics.cached_tokens;
      totals.total_cached_tokens = this.solveCacheReads ?? this.stepCacheReads;
    }
  }

  private endRound(usage: Fields, deferFinal: boolean): void {
    const start = this.roundStart;
    this.roundStart = undefined;
    this.streamingStep = undefined;
    this.assistantStarted = undefined;
    if (start === undefined) return;
    const owners = this.document.steps.slice(start).filter(step => step.source === "agent");
    const owner = owners[0];
    if (owners.length === 1 && owner && !owner.metrics) this.measure(owner, usage);
    // Some runners send the last response text only in their final event.
    if (!owners.length && deferFinal) this.finalUsage = usage;
  }
  append(type: string, value: JsonValue, at: string, measured = false): void {
    const doc = this.document;
    // A child that exits before its protocol handshake may only supply an error.
    if (!doc.extra.revision && type === "error") doc.extra.started_at = at;
    if ((!doc.extra.revision && type !== "start" && type !== "error") || (doc.extra.revision > 0 && type === "start") || doc.extra.complete)
      throw new Error("Unexpected event outside the active trajectory");
    const data = fields(value);
    doc.extra.revision++;
    if (type === "start") {
      doc.extra.started_at = at;
      doc.agent.name = string(data.harness ?? data.solver) ?? doc.agent.name;
      doc.agent.version = string(data.harnessVersion) ?? doc.agent.version;
      const model = string(data.model) ?? string(fields(data.model).name);
      if (model) doc.agent.model_name = model;
      const { systemPrompt, prompt, input, ...config } = data;
      this.step("system", string(systemPrompt) ?? "Session started", at, { type, ...config, ...(input !== undefined && { input }) });
      // Pi emits the full user message (including media) through its session.
      if (typeof prompt === "string") this.step("user", prompt, at);
      return;
    }
    if (type === "native_event") {
      (doc.extra.native_events ??= []).push(value);
      return;
    }
    if (type === "message_start") {
      if (data.role === "assistant") this.assistantStarted = at;
      return;
    }
    if (type === "message_part") {
      const id = string(data.id);
      if (!id) return;
      // A completed item replaces streamed fragments of that item only.
      // Keep partial text in place when a tool starts or the process exits.
      const step = this.messageParts.get(id) ?? this.step("agent", "", at);
      this.messageParts.set(id, step);
      const delta = string(data.delta) ?? "";
      if (data.thinking) step.reasoning_content = string(data.content) ?? (step.reasoning_content ?? "") + delta;
      else step.message = data.content == null ? String(step.message) + delta : message(data.content);
      if (data.usage) this.measure(step, fields(data.usage), id);
      return;
    }
    if (type === "message_usage") {
      const id = string(data.id);
      const step = id && this.meteredMessages.get(id);
      if (step) this.measure(step, fields(data.usage), id);
      return;
    }
    if (type === "message") {
      this.chat(data, at);
      return;
    }
    if (type === "status" || type === "model_step") {
      if (data.phase === "step_start") {
        this.roundStart = doc.steps.length;
        this.finalUsage = undefined;
        this.streamingStep = undefined;
        // Synthetic model boundaries must not replace native event timestamps.
        this.assistantStarted = type === "status" ? at : undefined;
      }
      if (data.phase === "step_end") this.endRound(fields(data.usage), type === "status");
      if (type === "model_step") return;
    }
    if (type === "tool_start" || type === "tool_call") { this.call(data, at, undefined, measured); return; }
    if (type === "tool_result") { this.result(data, at, measured); return; }
    if (type === "tool_call_usage") {
      // A live tool may already have been closed before its assistant
      // transcript arrives. Never match by position or by tool name.
      const id = string(data.callId);
      if (!id) return;
      const owners = doc.steps.filter(step => step.tool_calls?.some(call => call.tool_call_id === id));
      const owner = owners[0];
      if (owners.length === 1 && owner && !owner.metrics) this.measure(owner, fields(data.usage), string(data.id));
      return;
    }
    if (type === "tool_result_content") {
      const id = string(data.callId);
      const observation = id === undefined ? undefined : this.completedCalls.get(id);
      if (observation) observation.content = toolOutput(data.content);
      return;
    }
    if (type === "text" || type === "thinking") {
      this.fragment(type, string(data.text) ?? "", at);
      return;
    }
    if (type === "usage") {
      const m = doc.final_metrics;
      const input = count(data.inputTokens), output = count(data.outputTokens), total = count(data.totalTokens);
      if (data.authoritative === true) {
        delete m.total_prompt_tokens;
        delete m.total_completion_tokens;
        delete m.total_cost_usd;
        delete m.extra;
      }
      // The solve can include cache hits from unexpanded child agents.
      this.solveCacheReads = count(data.cacheReadTokens);
      const cached = this.solveCacheReads ?? (data.recovered ? undefined : this.stepCacheReads);
      if (cached === undefined) delete m.total_cached_tokens;
      else m.total_cached_tokens = cached;
      if (input !== undefined) m.total_prompt_tokens = Math.max(input, m.total_prompt_tokens ?? 0);
      if (output !== undefined) m.total_completion_tokens = Math.max(output, m.total_completion_tokens ?? 0);
      if (total !== undefined) m.extra = { total_tokens: Math.max(total, m.extra?.total_tokens ?? 0),
        ...(data.authoritative === true && { authoritative: true }) };
      // Failed solves have no SolveResult. Keep the known dimensions of
      // the selected ledger with its totals, never infer them from steps.
      if (m.extra && data.recovered === true) {
        m.extra.recovered = true;
        const reasoning = count(data.reasoningTokens), written = count(data.cacheWriteTokens);
        if (reasoning !== undefined) m.extra.reasoning_tokens = reasoning;
        if (written !== undefined) m.extra.cache_write_tokens = written;
        if (validModels(data.modelUsage)) m.extra.model_usage = data.modelUsage;
      }
      if (typeof data.costUsd === "number" && data.costUsd >= 0) m.total_cost_usd = data.costUsd;
      else if (typeof data.cost === "number" && data.cost >= 0) m.total_cost_usd = Math.max(data.cost, m.total_cost_usd ?? 0);
      return;
    }
    if (type === "end") {
      doc.extra.complete = true; doc.extra.status = string(data.status) ?? "completed"; doc.extra.ended_at = at;
      if (typeof data.finalText === "string") {
        doc.extra.final_text = data.finalText;
        const messages = doc.steps.flatMap(step => step.source === "agent" && typeof step.message === "string" && step.message ? [step.message] : []);
        // Some CLIs print a line ending after their last recorded reply. Preserve
        // both texts without adding a synthetic step for the same model response.
        const last = messages.at(-1);
        const printed = !this.finalUsage && last !== undefined &&
          (data.finalText === `${last}\n` || data.finalText === `${last}\r\n`);
        if (data.finalText && !printed && !messages.includes(data.finalText) && messages.join("") !== data.finalText) {
          const step = this.step("agent", data.finalText, at);
          if (this.finalUsage) this.measure(step, this.finalUsage);
        }
      }
      const { finalText, status, ...rest } = data;
      if (Object.keys(rest).length) this.step("system", "Session ended", at, { type, ...rest });
      return;
    }
    if (type === "error") { doc.extra.status = "failed"; doc.extra.ended_at = at; }
    this.step("system", string(data.message) ?? type, at, { type, details: value,
      ...(type === "error" && { invocation: { status: "error", error: string(data.message) ?? "error" } }) });
  }
}
