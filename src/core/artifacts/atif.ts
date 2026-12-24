import type { AttemptKey } from "../contracts/result.js";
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
    total_cached_tokens?: number; total_cost_usd?: number; extra?: { total_tokens: number; authoritative?: boolean } };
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
    const raw = fields(data.usage);
    const input = [raw.input ?? raw.input_tokens, raw.cacheRead ?? raw.cache_read_input_tokens, raw.cacheWrite ?? raw.cache_creation_input_tokens].map(count);
    const output = count(raw.output ?? raw.output_tokens);
    const cost = fields(raw.cost).total;
    const metrics: Record<string, number> = {};
    if (input.some(n => n !== undefined)) metrics.prompt_tokens = input.reduce<number>((sum, n) => sum + (n ?? 0), 0);
    if (output !== undefined) metrics.completion_tokens = output;
    const cached = count(raw.cacheRead ?? raw.cache_read_input_tokens);
    if (cached !== undefined) {
      metrics.cached_tokens = cached;
      const totals = this.document.final_metrics;
      totals.total_cached_tokens = (totals.total_cached_tokens ?? 0) + cached;
    }
    if (typeof cost === "number" && cost >= 0) metrics.cost_usd = cost;
    if (Object.keys(metrics).length) step.metrics = metrics;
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
    if (type === "message") {
      this.chat(data, at);
      return;
    }
    if (type === "status" && typeof data.phase === "string") {
      if (data.phase === "step_start") { this.streamingStep = undefined; this.assistantStarted = at; }
      if (data.phase === "step_end") { this.streamingStep = undefined; this.assistantStarted = undefined; }
    }
    if (type === "tool_start" || type === "tool_call") { this.call(data, at, undefined, measured); return; }
    if (type === "tool_result") { this.result(data, at, measured); return; }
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
        delete m.extra;
      }
      if (input !== undefined) m.total_prompt_tokens = Math.max(input, m.total_prompt_tokens ?? 0);
      if (output !== undefined) m.total_completion_tokens = Math.max(output, m.total_completion_tokens ?? 0);
      if (total !== undefined) m.extra = { total_tokens: Math.max(total, m.extra?.total_tokens ?? 0),
        ...(data.authoritative === true && { authoritative: true }) };
      if (typeof data.costUsd === "number" && data.costUsd >= 0) m.total_cost_usd = data.costUsd;
      else if (typeof data.cost === "number" && data.cost >= 0) m.total_cost_usd = Math.max(data.cost, m.total_cost_usd ?? 0);
      return;
    }
    if (type === "end") {
      doc.extra.complete = true; doc.extra.status = string(data.status) ?? "completed"; doc.extra.ended_at = at;
      if (typeof data.finalText === "string") {
        doc.extra.final_text = data.finalText;
        const messages = doc.steps.flatMap(step => step.source === "agent" && typeof step.message === "string" && step.message ? [step.message] : []);
        if (data.finalText && !messages.includes(data.finalText) && messages.join("") !== data.finalText) this.step("agent", data.finalText, at);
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
