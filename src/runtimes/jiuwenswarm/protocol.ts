import { sumDetails, tokenDetails, usageDetails, validUsage } from "../../core/results/usage.js";
import { observePythonUsage, readUsageCheckpoint, SolverFailureError, SolverTimeoutError, withModelUsage, type UsageSnapshot } from "../shared/model-usage.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessHandle } from "../../core/contracts/environment.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { Usage } from "../../core/contracts/result.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { PhaseTimeoutError } from "../../core/policies/phase-timeout.js";
import { ModelOutputTruncatedError } from "../../core/policies/model-output-truncated.js";
import { TrajectoryWriter } from "../../core/artifacts/trajectory.js";
import { externalizeMedia } from "../multimodal/evidence.js";
import { machineSession, readStdout } from "./session.js";

const DEFAULT_LIMITS = {
  maxEnvelopeBytes: 64 * 1024 * 1024,
  maxStderrBytes: 1024 * 1024,
};

class JiuwenswarmProtocolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "JiuwenswarmProtocolError";
  }
}

function malformed(label: string, message: string, options?: ErrorOptions): JiuwenswarmProtocolError {
  return new JiuwenswarmProtocolError("SOLVER_PROTOCOL_INVALID", `${label} ${message}`, options);
}

function outputLimit(label: string, message: string): JiuwenswarmProtocolError {
  return new JiuwenswarmProtocolError("SOLVER_PROTOCOL_INVALID", `${label} ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw malformed("jiuwenswarm", `${path} must be an object`);
  return value;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string") throw malformed("jiuwenswarm", `${path} must be a string`);
  return value;
}

/** First string field among the payload keys the runtime writes for assistant text. */
function text(payload: Record<string, unknown>): string {
  for (const key of ["delta", "content", "text", "message", "answer"]) {
    const value = payload[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return "";
}

function redactText(value: string, secret: string): string {
  if (secret === "") return value;
  for (const sensitive of new Set([secret, encodeURIComponent(secret)])) {
    value = value.replaceAll(sensitive, "[redacted]");
  }
  return value;
}

/** Tool arguments/results can nest credentials in JSON values or property names. */
function redact(value: unknown, secret: string): JsonValue {
  if (typeof value === "string") return redactText(value, secret);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(item => redact(item, secret));
  if (!isRecord(value)) return null;
  const result: Record<string, JsonValue> = Object.create(null);
  for (const [key, item] of Object.entries(value)) result[redactText(key, secret)] = redact(item, secret);
  return result;
}

function firstString(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string" && value !== "") ?? null;
}

function eventTimestamp(value: unknown): string | undefined {
  // Native chat timestamps are Unix milliseconds. Other native events can use seconds or ISO timestamps.
  const milliseconds = typeof value === "number" && value > 0 ? (value < 1e11 ? value * 1_000 : value)
    : typeof value === "string" ? Date.parse(value) : NaN;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** The native tool_call payload uses name/arguments/tool_call_id. */
function toolCallData(payload: Record<string, unknown>, secret: string): JsonValue {
  const call = isRecord(payload.tool_call) ? payload.tool_call : payload;
  const fn = isRecord(call.function) ? call.function : {};
  let input: unknown = call.arguments ?? fn.arguments ?? call.input ?? null;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      // Some tools use a plain string argument; preserve it as diagnostic data.
    }
  }
  return redact({
    callId: firstString(call.tool_call_id, call.toolCallId, call.id),
    tool: firstString(call.name, call.tool_name, fn.name, call.tool) ?? "unknown",
    input,
  }, secret);
}

function toolResultData(payload: Record<string, unknown>, secret: string): JsonValue {
  const result = isRecord(payload.tool_result) ? payload.tool_result : payload;
  const failed = result.success === false || result.is_error === true ||
    ["error", "failed", "interrupted", "cancelled"].includes(String(result.status));
  return redact({
    callId: firstString(result.tool_call_id, result.toolCallId, result.id),
    tool: firstString(result.tool_name, result.name, result.tool) ?? "unknown",
    status: failed ? "error" : "completed",
    // rendered_result is the text the model actually received; result is the
    // runtime's compatibility display string, raw_output its structured fallback.
    result: result.rendered_result ?? result.result ?? result.raw_output ?? null,
  }, secret);
}

function errorInfo(payload: Record<string, unknown>): string {
  const raw = payload.error;
  if (typeof raw === "string" && raw.trim() !== "") return raw;
  if (isRecord(raw)) {
    const nested = raw.message ?? raw.content;
    if (typeof nested === "string" && nested.trim() !== "") return nested;
  }
  const message = payload.message ?? payload.content;
  if (typeof message === "string" && message.trim() !== "") return message;
  return "Runtime execution failed";
}

function runtimeFailure(event: Record<string, unknown>, payload: Record<string, unknown>, secret: string): Error {
  const diagnostic = new JiuwenswarmProtocolError(
    "INTERNAL_ERROR",
    `jiuwenswarm reported an error: ${redactText(errorInfo(payload), secret)}`,
  );
  // Only the native response guard's exact, typed terminal event is recoverable.
  // Missing contexts and context-update failures are runtime errors, not truncation.
  if (event.channel_id === "process_cli" && payload.event_type === "chat.error" &&
    payload.error_type === "EmptyLengthResponseError") {
    for (const reason of ["recovery-exhausted", "iteration-budget-exhausted"] as const) {
      if (payload.error === `EMPTY_TRUNCATED_MODEL_RESPONSE: ${reason}; recovery limit=1`)
        return new ModelOutputTruncatedError(reason, diagnostic.message, { cause: diagnostic });
    }
  }
  // The current process CLI has no typed deadline field. Match only its own
  // explicit deadline event; an arbitrary tool/model timeout is not this phase.
  if (event.channel_id === "process_cli" && event.ok === false && payload.event_type === "runtime.error" &&
    payload.error === "process CLI execution timed out") {
    return new PhaseTimeoutError("execute", diagnostic.message, { cause: diagnostic, code: "SOLVER_AGENT_TIMEOUT" });
  }
  return diagnostic;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function counter(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function usageOf(payload: Record<string, unknown>): Usage | null {
  const usage = payload.usage;
  if (!isRecord(usage)) return null;
  const input = counter(usage.input_tokens);
  const output = counter(usage.output_tokens);
  const total = counter(usage.total_tokens) ?? (input !== null && output !== null ? counter(input + output) : null);
  if (input === null && output === null && total === null) return null;
  return { ...usageDetails(usage), inputTokens: input, outputTokens: output, totalTokens: total,
    ...(usage.cache_authoritative === true && counter(usage.cache_read_tokens) != null &&
      { cacheReadTokens: counter(usage.cache_read_tokens) }) };
}

/** `chat.usage_metadata` carries counters nested under `metadata.usage_metadata`. */
function usageMetadataOf(payload: Record<string, unknown>): Usage | null {
  const metadata = payload.metadata;
  if (!isRecord(metadata)) return null;
  return usageOf({ usage: metadata.usage_metadata });
}

// A later result can include calls made after chat.usage_summary. Never
// combine the summary's details with a larger result from another scope.
function nativeUsage(summary: Usage | null, terminal: Usage | null): Usage | null {
  if (!terminal || !validUsage(terminal)) return summary;
  if (!summary || !validUsage(summary) || (terminal.totalTokens ?? -1) > (summary.totalTokens ?? -1)) return terminal;
  return summary;
}

// The control record and the numeric checkpoint describe the same relay.
// Keep one snapshot, including any model attribution available only on stderr.
async function relayUsage(root: string, control: UsageSnapshot | undefined, interrupted: boolean): Promise<UsageSnapshot | undefined> {
  // A complete final control record already covers all dispatched calls.
  if (!interrupted && control?.requests && control.reported === control.requests) return control;
  const saved = await readUsageCheckpoint(root);
  if (!saved) return control;
  if (!control) return saved;
  if (saved.requests < control.requests || saved.reported < control.reported) return control;
  if (saved.reported > control.reported ||
      ((saved.provisional ?? 0) > (control.provisional ?? 0) &&
        (saved.usage.totalTokens ?? 0) > (control.usage.totalTokens ?? 0))) return saved;
  // A matching checkpoint can restore missing detail, never supply fields
  // from a different request population or override an observed counter.
  if (saved.requests !== control.requests || saved.provisional !== control.provisional ||
      saved.usage.inputTokens !== control.usage.inputTokens || saved.usage.outputTokens !== control.usage.outputTokens ||
      [...tokenDetails, "costUsd" as const].some(key =>
        control.usage[key] != null && saved.usage[key] != null && control.usage[key] !== saved.usage[key]))
    return control;
  const usage = { ...control.usage, ...saved.usage };
  return validUsage(usage) ? { ...control, usage } : control;
}

/** Assemble assistant text the same way the runtime's own one-shot summary does. */
function assembleText(deltas: string, final: string): string {
  if (final !== "" && final.startsWith(deltas)) return final;
  if (final !== "" && !deltas.includes(final)) return deltas + final;
  return deltas === "" ? final : deltas;
}

type CollectedText = { text: string; truncated: boolean };

async function collectText(source: AsyncIterable<Uint8Array>, maximum: number): Promise<CollectedText> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let remaining = maximum;
  for await (const chunk of source) {
    if (remaining > 0) chunks.push(decoder.decode(chunk.subarray(0, remaining), { stream: true }));
    remaining -= chunk.byteLength;
  }
  return { text: chunks.join("") + decoder.decode(), truncated: remaining < 0 };
}

function stderrEvidence(value: CollectedText, secret: string, maximum: number): string {
  const text = redactText(value.text, secret);
  if (!value.truncated) return text;
  return `${text}${text.endsWith("\n") ? "" : "\n"}[stderr truncated after ${maximum} bytes]\n`;
}

type Envelope = { ok: boolean; events: unknown[]; result?: Record<string, unknown> };

/** Only a complete stream can succeed. Its verified prefix is still useful on interruption. */
function envelopeReader() {
  let sequence = 0;
  let legacy: Envelope | undefined;
  let result: Record<string, unknown> | undefined;
  let request: string | undefined;
  let session: string | undefined;
  const inspect = (value: unknown) => {
    if (result) throw malformed("jiuwenswarm", "unexpected record after result");
    if (isRecord(value) && typeof value.ok === "boolean" && Array.isArray(value.events) && !request) {
      legacy = { ...value, ok: value.ok, events: value.events };
      return;
    }
    if (!request && (!isRecord(value) || (value.type !== "event" && value.type !== "result"))) return;
    const frame = record(value, "JSONL record");
    if (legacy || frame.schema_version !== "0.1" || frame.sequence !== sequence)
      throw malformed("jiuwenswarm", "invalid JSONL schema or sequence");
    request ??= string(frame.request_id, "request_id");
    if (frame.session_id != null) session ??= string(frame.session_id, "session_id");
    if (!request || frame.request_id !== request || (session && session !== frame.session_id))
      throw malformed("jiuwenswarm", "inconsistent JSONL request or session");
    if (frame.type === "result") {
      result = frame;
    } else if (frame.type === "event") {
      const type = string(frame.event_type, "event_type");
      const payload = frame.payload === null ? {} : record(frame.payload, "payload");
      if (payload.event_type !== undefined && payload.event_type !== type)
        throw malformed("jiuwenswarm", "inconsistent event type");
      const event = { ...frame, channel_id: "process_cli", payload: { ...payload, event_type: type } };
      sequence++;
      return event;
    } else throw malformed("jiuwenswarm", "unexpected JSONL record");
  };
  return {
    get machine() { return request !== undefined; },
    line(line: string) {
      if (!line.trim()) return;
      let value: unknown;
      try { value = JSON.parse(line); } catch {
        if (request) throw malformed("jiuwenswarm", "invalid JSONL record");
        return; // Legacy CLIs may emit startup diagnostics.
      }
      return inspect(value);
    },
    finish(text: string, events: unknown[] = []): Envelope {
      if (!request && !legacy) {
        if (!text.trim()) throw malformed("jiuwenswarm", "stdout is empty; no JSON envelope was produced");
        // Some older checkouts pretty-print a single envelope.
        let value: unknown;
        try { value = JSON.parse(text); } catch { /* No recognizable envelope. */ }
        if (value !== undefined) inspect(value);
      }
      if (legacy) return legacy;
      if (!result) throw malformed("jiuwenswarm", request ? "missing JSONL result" : "stdout did not contain a JSON envelope");
      const ok = result.status === "completed" && result.exit_code === 0 && result.error == null;
      if (ok && result.output !== null) string(result.output, "result.output");
      return { ok, events, result };
    },
  };
}

export function parseJiuwenswarmEnvelope(text: string): Envelope {
  const reader = envelopeReader();
  const events: unknown[] = [];
  for (const line of text.split("\n")) {
    const event = reader.line(line);
    if (event) events.push(event);
  }
  return reader.finish(text, events);
}

function solveDeadline(signal: AbortSignal): PhaseTimeoutError | undefined {
  if (!signal.aborted) return;
  if (signal.reason instanceof PhaseTimeoutError) return signal.reason;
  if (signal.reason?.name === "TimeoutError")
    return new PhaseTimeoutError("execute", "JiuwenSwarm solve deadline exceeded", {
      code: "SOLVER_AGENT_TIMEOUT", cause: signal.reason,
    });
}

/**
 * Consume the jiuwenswarm JSON event envelope and persist the native evidence.
 * `finalText` feeds the benchmark grader; usage counters are best-effort.
 */
export async function consumeJiuwenswarm(
  handle: ProcessHandle,
  context: AttemptContext,
  secret: string,
  limits: typeof DEFAULT_LIMITS = DEFAULT_LIMITS,
): Promise<SolveResult> {
  context.activity?.({ message: "JiuwenSwarm is running; this executor does not provide live tool details", activity: false });
  const sessionPath = join(context.paths.execution, "session.jsonl");
  const stderrPath = join(context.paths.execution, "stderr.log");
  const trajectory = new TrajectoryWriter(join(context.paths.execution, "trajectory.json"), context.key);
  // The trajectory must begin with a durable start event: the collection gate
  // reads the prefix back and rejects any other first sequence type.
  await trajectory.append("start", { harness: "jiuwenswarm", ...(context.modelName && { model: context.modelName }), ...(context.prompt !== undefined && { prompt: redactText(context.prompt, secret) }) }, true);
  let session: FileHandle;
  try {
    session = await open(sessionPath, "a", 0o600);
  } catch (error) {
    await Promise.allSettled([handle.stop(100), trajectory.close()]);
    throw error;
  }
  // Stopping a process can reject a pipe read or its exit promise. Still drain
  // the other pipe so a late accounting record accompanies the verified prefix.
  let processFailure: JiuwenswarmProtocolError | undefined;
  async function* drain(stream: AsyncIterable<Uint8Array>) {
    try { yield* stream; }
    catch (cause) {
      if (!context.signal.aborted) {
        processFailure ??= malformed("jiuwenswarm", "process stream interrupted", { cause });
        await requestStop();
      }
    }
  }
  let stdout: ReturnType<typeof readStdout> | undefined;
  let snapshot: UsageSnapshot | undefined;
  let stopRequested = false;
  const requestStop = async (): Promise<void> => {
    if (stopRequested) return;
    stopRequested = true;
    try {
      await handle.stop(100);
    } catch {
      // Preserve the protocol or cancellation error that required termination.
    }
  };
  const onAbort = (): void => {
    void requestStop();
  };
  context.signal.addEventListener("abort", onAbort, { once: true });
  if (context.signal.aborted) void requestStop();

  const stderr = collectText(observePythonUsage(drain(handle.stderr), value => { snapshot = value; }), limits.maxStderrBytes);
  let runtimeErrorAt: string | undefined;
  let recordedUsage = false;
  try {
    let deltas = "";
    let final = "";
    let error: Error | undefined;
    let outputTruncated = false;
    let usage: Usage | null = null;
    const stepCounts: Usage[] = [];
    let pendingDeltas = "";
    let pendingFinal = "";
    let pendingThinking = "";
    let pendingTextAt: string | undefined;
    let pendingThinkingAt: string | undefined;
    let finishedAt: string | undefined;
    const flushText = async (): Promise<void> => {
      const value = assembleText(pendingDeltas, pendingFinal);
      if (value !== "") await trajectory.appendAt("text", { text: redactText(value, secret) }, pendingTextAt);
      pendingDeltas = "";
      pendingFinal = "";
      pendingTextAt = undefined;
    };
    const flushThinking = async (): Promise<void> => {
      if (pendingThinking !== "") {
        await trajectory.appendAt("thinking", { text: redactText(pendingThinking, secret) }, pendingThinkingAt);
        pendingThinking = "";
        pendingThinkingAt = undefined;
      }
    };
    const flushOutput = async (): Promise<void> => {
      await flushText();
      await flushThinking();
    };
    // One model response can include reasoning, text and multiple tool calls.
    // Only a single usage record in the same execution can describe that step.
    let round: { id: string; ambiguous: boolean; usage?: Usage | null } | undefined;
    const endRound = async () => {
      if (!round) return;
      const counts = round.ambiguous ? null : round.usage ?? null;
      if (counts) stepCounts.push(counts);
      await trajectory.append("model_step", { phase: "step_end", usage: counts });
      round = undefined;
    };
    const consumeEvent = async (raw: unknown) => {
      const event = record(raw, "event");
      // A terminal event may carry no payload (`payload: null`); treat it as
      // an empty record instead of a protocol error.
      const payload =
        event.payload === null || event.payload === undefined ? {} : record(event.payload, "event.payload");
      if (typeof payload.event_type !== "string") return;
      const eventType = payload.event_type;
      const at = eventTimestamp(payload.timestamp);
      if (eventType === "chat.llm_call_start") {
        await flushOutput();
        await endRound();
      }
      if (["chat.reasoning", "chat.delta", "chat.final", "chat.tool_call", "tool.use", "chat.usage_metadata"].includes(eventType)) {
        const id = typeof payload.execution_id === "string" ? payload.execution_id : "";
        if (!round) {
          round = { id, ambiguous: !id };
          await trajectory.append("model_step", { phase: "step_start" });
        }
        if (round.id !== id) round.ambiguous = true;
        if (eventType === "chat.usage_metadata") {
          if (round.usage !== undefined) round.ambiguous = true;
          round.usage = usageMetadataOf(payload);
        }
      }
      if (eventType === "chat.reasoning") {
        const value = text(payload);
        if (value !== "") {
          await flushText();
          pendingThinkingAt ??= at;
          pendingThinking += value;
        }
      } else if (eventType === "chat.delta") {
        const value = text(payload);
        if (value !== "") {
          await flushThinking();
          pendingTextAt ??= at;
          deltas += value;
          pendingDeltas += value;
        }
      } else if (eventType === "chat.final") {
        finishedAt = at;
        const value = text(payload);
        if (value !== "") {
          await flushThinking();
          pendingTextAt ??= at;
          final = value;
          pendingFinal = value;
        }
      } else if (eventType === "chat.tool_call" || eventType === "tool.use") {
        // Coalesce streaming text at tool boundaries so thousands of deltas do
        // not become redundant events or duplicate the eventual chat.final.
        await flushOutput();
        await trajectory.appendAt("tool_call", toolCallData(payload, secret), at);
      } else if (eventType === "chat.tool_result" || eventType === "tool.result") {
        await flushOutput();
        await endRound();
        await trajectory.appendAt("tool_result", externalizeMedia(toolResultData(payload, secret), context.paths.execution), at);
      }
      if (eventType === "chat.usage_summary") {
        const mapped = usageOf(payload);
        if (mapped !== null) usage = mapped;
      }
      if (eventType === "chat.error" || eventType === "runtime.error" || event.ok === false) {
        const failure = runtimeFailure(event, payload, secret);
        if (failure instanceof ModelOutputTruncatedError) {
          outputTruncated = true;
          const warning = { code: failure.code,
            message: `${failure.message}; continuing evaluation with the actual output.` };
          context.warning?.(warning);
          await flushOutput();
          await trajectory.appendAt("warning", warning, at);
        } else if (error === undefined) {
          error = failure;
          runtimeErrorAt = at;
        }
      }
    };

    const reader = envelopeReader();
    const native = machineSession(session, limits.maxEnvelopeBytes);
    const evidence = (raw: unknown) => externalizeMedia(redact(raw, secret), context.paths.execution);
    let invalid: JiuwenswarmProtocolError | undefined;
    stdout = readStdout(drain(handle.stdout), limits.maxEnvelopeBytes, async line => {
      if (invalid) return reader.machine;
      try {
        const event = reader.line(line);
        if (event) {
          await native.append(evidence(event));
          await consumeEvent(event);
        }
      } catch (cause) {
        if (!(cause instanceof JiuwenswarmProtocolError)) throw cause;
        invalid = cause;
      }
      return reader.machine;
    });
    const [exit, stdoutText, stderrText] = await Promise.all([
      handle.done.catch(async (cause: unknown) => {
        if (!context.signal.aborted) {
          processFailure ??= new JiuwenswarmProtocolError("SOLVER_PROCESS_CRASHED", "jiuwenswarm process failed", { cause });
          await requestStop();
        }
        return { code: null, signal: null };
      }),
      stdout, stderr,
    ]);
    await writeFile(stderrPath, stderrEvidence(stderrText, secret, limits.maxStderrBytes), {
      encoding: "utf8",
      mode: 0o600,
    });
    let envelope: Envelope;
    try {
      if (processFailure) throw processFailure;
      if (stdoutText.problem === "encoding") throw malformed("jiuwenswarm", "invalid UTF-8 in stdout");
      if (stdoutText.problem === "oversize") throw outputLimit("jiuwenswarm", "stdout record exceeded " + limits.maxEnvelopeBytes + " bytes");
      if (exit.code === 78 && !context.signal.aborted && stdoutText.configurationLine) {
        let diagnostic: unknown;
        try { diagnostic = JSON.parse(stdoutText.configurationLine); } catch { /* Report the protocol error below. */ }
        if (isRecord(diagnostic) && typeof diagnostic.evaluatorConfigurationError === "string")
          throw new JiuwenswarmProtocolError("CONFIG_INVALID", redactText(diagnostic.evaluatorConfigurationError, secret));
      }
      if (invalid) throw invalid;
      // JSONL frames are consumed incrementally and leave the legacy stdout buffer empty.
      if (!reader.machine && !stdoutText.text.trim() && (exit.signal !== null || exit.code === 143 || exit.code === 137))
        throw new JiuwenswarmProtocolError("SOLVER_PROCESS_CRASHED", `jiuwenswarm terminated before producing output (${exit.signal ?? exit.code})`);
      envelope = reader.finish(stdoutText.text);
    } catch (cause) {
      if (!(cause instanceof JiuwenswarmProtocolError)) throw cause;
      error = cause;
      envelope = { ok: false, events: [] };
    }
    const terminal = envelope.result;
    if (reader.machine) {
      const summary = await native.finish(envelope.ok, terminal && evidence(terminal));
      await trajectory.append("native_event", summary);
    } else {
      const legacy = evidence(envelope);
      await session.appendFile(JSON.stringify(legacy) + "\n", "utf8");
      await trajectory.append("native_event", legacy);
      for (const raw of envelope.events) await consumeEvent(raw);
    }
    if (terminal) {
      usage = nativeUsage(usage, usageOf(terminal));
      if (!envelope.ok && !outputTruncated) {
        const detail = isRecord(terminal.error) ? terminal.error.message : terminal.error;
        const message = redactText(firstString(detail, terminal.status) ?? "unsuccessful completion", secret);
        if (terminal.status === "timed_out")
          error = new PhaseTimeoutError("execute", message, { code: "SOLVER_AGENT_TIMEOUT" });
        else error ??= new JiuwenswarmProtocolError("INTERNAL_ERROR", "jiuwenswarm reported an error: " + message);
      }
      // output covers the entire session, including text flushed before tools.
      if (typeof terminal.output === "string" && !deltas && !final) pendingFinal = terminal.output;
    }
    // RSI's trajectory reader consumes data.text rather than end.finalText.
    await flushOutput();
    await endRound();
    if (!envelope.ok && error === undefined && !outputTruncated)
      error = new JiuwenswarmProtocolError("INTERNAL_ERROR", "jiuwenswarm reported an error: Runtime reported an unsuccessful completion");
    if (!error && (exit.code !== 0 || exit.signal !== null)) {
      error = new JiuwenswarmProtocolError(
        "SOLVER_PROCESS_CRASHED",
        `jiuwenswarm exited with code ${exit.code ?? exit.signal}`,
      );
    }
    const control = snapshot;
    snapshot = await relayUsage(context.paths.root, control, !!error || context.signal.aborted);
    // Without a terminal summary, retain only unambiguous model rounds.
    if (!usage && stepCounts.length) {
      const sum = (key: "inputTokens" | "outputTokens" | "totalTokens") =>
        stepCounts.every(row => row[key] != null) ? stepCounts.reduce((n, row) => n + (row[key] ?? 0), 0) : null;
      usage = { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"),
        totalTokens: sum("totalTokens"), ...sumDetails(stepCounts) };
    }
    const finalText = redactText(typeof terminal?.output === "string" ? terminal.output : assembleText(deltas, final), secret);
    const result = withModelUsage({ finalText, usage: usage ?? { inputTokens: null, outputTokens: null, totalTokens: null } }, snapshot);
    const resolvedUsage = result.usage;
    const interrupted = !!error || context.signal.aborted;
    const accounting = result.observations && typeof result.observations === "object" && !Array.isArray(result.observations)
      ? result.observations.tokenAccounting : undefined;
    if (accounting && typeof accounting === "object" && !Array.isArray(accounting) &&
        (interrupted || !control || snapshot?.requests !== control.requests || snapshot.reported !== control.reported))
      accounting.complete = false;
    const sessionRecord = {
      schemaVersion: 1,
      at: new Date().toISOString(),
      exitCode: exit.code,
      usage: resolvedUsage,
      ...(accounting && { tokenAccounting: accounting }),
      ...(stdoutText.problem === "oversize" ? { truncated: true } : {}),
    };
    await session.appendFile(`${JSON.stringify(sessionRecord)}\n`, "utf8");
    await trajectory.append("native_event", sessionRecord);
    const recovered = interrupted && resolvedUsage.totalTokens !== null && validUsage(resolvedUsage);
    await trajectory.append("usage", { ...resolvedUsage, authoritative: !!snapshot || recovered, ...(recovered && { recovered }) });
    recordedUsage = true;
    error = solveDeadline(context.signal) ?? error;
    if (error) {
      if (!usage && !snapshot?.reported && !snapshot?.provisional) throw error;
      if (error instanceof PhaseTimeoutError) throw new SolverTimeoutError(error, result);
      if (error instanceof JiuwenswarmProtocolError) throw new SolverFailureError(error, result);
      throw error;
    }
    context.signal.throwIfAborted();
    await trajectory.appendAt("end", { status: "completed", finalText }, finishedAt, true);
    return terminal || snapshot || stderrText.truncated ? result : { finalText, usage: resolvedUsage };
  } catch (error) {
    await requestStop();
    const settled = await Promise.allSettled([stdout, stderr, handle.done]);
    const settledStderr = settled[1]?.status === "fulfilled" ? settled[1].value : { text: "", truncated: false };
    const settledStdout = settled[0]?.status === "fulfilled" && settled[0].value ? settled[0].value : { text: "", truncated: false };
    await writeFile(stderrPath, stderrEvidence(settledStderr, secret, limits.maxStderrBytes), {
      encoding: "utf8",
      mode: 0o600,
    });
    const failure = error instanceof SolverTimeoutError ? error :
      solveDeadline(context.signal) ?? (context.signal.aborted ? context.signal.reason : error);
    try {
      // A pipe can fail before an envelope exists. Preserve the drained relay
      // ledger even then, without changing the original exception or status.
      if (!recordedUsage) {
        const ledger = await relayUsage(context.paths.root, snapshot, true);
        if (ledger?.usage.totalTokens != null)
          await trajectory.append("usage", { ...ledger.usage, authoritative: true, recovered: true });
      }
      await trajectory.appendAt(
        "error",
        {
          code: failure instanceof JiuwenswarmProtocolError || failure instanceof SolverFailureError || failure instanceof PhaseTimeoutError ||
            failure instanceof ModelOutputTruncatedError
            ? failure.code : "SOLVER_PROTOCOL_INVALID",
          message: redactText(errorMessage(failure), secret),
          ...(settledStdout.text.trim() ? { stdoutTail: redactText(settledStdout.text.trim(), secret).slice(0, 2000) } : {}),
        },
        context.signal.aborted ? undefined : runtimeErrorAt,
        true,
      );
    } catch {
      // The original process/protocol/cancellation failure stays authoritative.
    }
    throw failure;
  } finally {
    context.signal.removeEventListener("abort", onAbort);
    await Promise.allSettled([session.close(), trajectory.close()]);
  }
}
