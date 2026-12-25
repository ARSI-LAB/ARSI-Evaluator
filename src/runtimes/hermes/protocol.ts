import { sumDetails, usageDetails, validModels, validUsage } from "../../core/results/usage.js";
import { observePythonUsage, withModelUsage, type UsageSnapshot } from "../shared/model-usage.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { open, readFile, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { ProcessHandle } from "../../core/contracts/environment.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { Usage } from "../../core/contracts/result.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import { redactEvidence } from "../../core/errors/diagnostics.js";
import { assertJsonValue } from "../../core/validation/input.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { TrajectoryWriter } from "../../core/artifacts/trajectory.js";
import { appendLiveTrajectory, liveTrajectoryEvent } from "../shared/live-trajectory.js";
import { externalizeMedia } from "../multimodal/evidence.js";

export type HermesProtocolLimits = {
  maxStdoutBytes: number;
  maxStderrBytes: number;
};

export const DEFAULT_LIMITS: HermesProtocolLimits = {
  maxStdoutBytes: 64 * 1024 * 1024,
  maxStderrBytes: 1024 * 1024,
};

export class HermesProtocolError extends Error {
  constructor(readonly code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HermesProtocolError";
  }
}

function validatedLimits(value: HermesProtocolLimits): HermesProtocolLimits {
  const limits = { ...value };
  for (const [name, limit] of Object.entries(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError(`${name} must be a positive safe integer`);
  }
  return limits;
}

function redactText(value: string, secret: string): string {
  if (secret === "") return value;
  for (const sensitive of new Set([secret, encodeURIComponent(secret)])) {
    value = value.replaceAll(sensitive, "[redacted]");
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CollectedText = { text: string; truncated: boolean };

async function collectText(source: AsyncIterable<Uint8Array>, maximum: number): Promise<CollectedText> {
  const chunks: Buffer[] = [];
  let retained = 0;
  let truncated = false;
  for await (const chunk of source) {
    const remaining = maximum - retained;
    if (remaining > 0) {
      const kept = chunk.subarray(0, remaining);
      chunks.push(Buffer.from(kept));
      retained += kept.byteLength;
    }
    if (chunk.byteLength > Math.max(0, remaining)) truncated = true;
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks, retained)), truncated };
}

async function* readLiveOutput(source: AsyncIterable<Uint8Array>, id: string, maximum: number,
  accept: (line: string) => Promise<void>): AsyncIterable<Uint8Array> {
  const prefix = Buffer.from(`\x1e${id} `);
  let pending = Buffer.alloc(0);
  let eventBytes = 0;
  let terminalOutput = false;
  for await (const chunk of source) {
    if (terminalOutput) { yield chunk; continue; }
    let bytes = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    pending = Buffer.alloc(0);
    while (bytes.length) {
      const length = Math.min(prefix.length, bytes.length);
      if (!bytes.subarray(0, length).equals(prefix.subarray(0, length))) {
        terminalOutput = true;
        yield bytes;
        break;
      }
      const end = bytes.indexOf(10, prefix.length);
      if (eventBytes + (end < 0 ? bytes.length : end + 1) > maximum)
        throw new HermesProtocolError("SOLVER_PROTOCOL_INVALID", "Hermes live trajectory exceeds the output limit");
      if (end < 0) { pending = bytes; break; }
      eventBytes += end + 1;
      await accept(bytes.subarray(prefix.length, end).toString("utf8"));
      bytes = bytes.subarray(end + 1);
    }
  }
  if (pending.length >= prefix.length)
    throw new HermesProtocolError("SOLVER_PROTOCOL_INVALID", "Incomplete Hermes live trajectory frame");
  if (pending.length) yield pending;
}

function asRecord(value: JsonValue): Record<string, JsonValue> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function transcriptMessage(message: Record<string, JsonValue>, calls: Set<string>): JsonValue | undefined {
  if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) return message;
  const toolCalls = message.tool_calls.filter(call => {
    const id = asRecord(call)?.id;
    return typeof id !== "string" || !calls.has(id);
  });
  if (toolCalls.length === message.tool_calls.length) return message;
  return toolCalls.length || message.content || message.reasoning_content ? { ...message, tool_calls: toolCalls } : undefined;
}

function stderrEvidence(value: CollectedText, secret: string, maximum: number): string {
  const text = redactText(value.text, secret);
  if (!value.truncated) return text;
  return `${text}${text.endsWith("\n") ? "" : "\n"}[stderr truncated after ${maximum} bytes]\n`;
}

function token(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function hermesCounts(row: Record<string, JsonValue>): Usage {
  const inputTokens = token(row.input_tokens), outputTokens = token(row.output_tokens);
  const totalTokens = inputTokens == null || outputTokens == null ? token(row.total_tokens) : token(inputTokens + outputTokens);
  // The native one-shot report includes cache reads/writes in input_tokens.
  // Its normalized fields default to zero even when a provider omitted them.
  const details = usageDetails(row);
  if (row.reasoning_tokens === 0) delete details.reasoningTokens;
  const read = token(row.cache_read_tokens), write = token(row.cache_write_tokens);
  if (read) details.cacheReadTokens = read;
  if (write) details.cacheWriteTokens = write;
  const counts = { inputTokens, outputTokens, totalTokens };
  const usage = { ...counts, ...details };
  return validUsage(usage) ? usage : counts;
}

function hermesUsage(record: Record<string, JsonValue>, secret: string): Usage {
  const main = hermesCounts(record);
  const model = record.model;
  const groups = typeof model === "string" && redactText(model, secret) === model ? { [model]: main } : undefined;
  const modelUsage = main.totalTokens != null && validModels(groups) ? { modelUsage: groups } : {};
  const auxiliary = asRecord(record.auxiliary ?? null);
  const inclusive = asRecord(record.total_including_auxiliary ?? null);
  // A separate auxiliary ledger has no guaranteed model attribution.
  if (auxiliary && inclusive && main.inputTokens != null && main.outputTokens != null) {
    const aux = hermesCounts(auxiliary);
    if (aux.inputTokens != null && aux.outputTokens != null && aux.totalTokens) {
      const inputTokens = main.inputTokens + aux.inputTokens, outputTokens = main.outputTokens + aux.outputTokens;
      const totalTokens = inputTokens + outputTokens;
      if (token(inclusive.total_tokens) === totalTokens)
        return { inputTokens, outputTokens, totalTokens, ...sumDetails([main, aux]), ...modelUsage };
    }
  }
  return { ...main, ...modelUsage };
}

/** Read usage and the Evaluator runner's typed terminal output evidence. */
async function readUsageFile(path: string, secret: string): Promise<{ usage: Usage; truncatedFinalText: string | null; messages: JsonValue[]; nativeUsage: JsonValue }> {
  const unknown = { usage: { inputTokens: null, outputTokens: null, totalTokens: null }, truncatedFinalText: null, messages: [], nativeUsage: null };
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return unknown;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; }
  catch { return unknown; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return unknown;
  assertJsonValue(value);
  const { evaluator_messages: transcript, ...record } = value as Record<string, JsonValue>;
  const messages = transcript ?? [];
  assertJsonValue(messages);
  if (!Array.isArray(messages)) throw new Error("Invalid Hermes conversation evidence");
  const output = record.evaluator_output;
  const truncatedFinalText = typeof output === "object" && output !== null && !Array.isArray(output)
    && "finishReason" in output && output.finishReason === "length"
    && "finalText" in output && typeof output.finalText === "string"
    && record.interrupted !== true && record.failure == null
    ? output.finalText : null;
  return {
    usage: hermesUsage(record, secret),
    truncatedFinalText, messages: messages.map(message => redactEvidence(message, [secret])), nativeUsage: redactEvidence(record, [secret]),
  };
}

/**
 * Consume a Hermes headless (`-z`) run: gate on the exit code, treat stdout as
 * the final answer on success, or use captured model text for a confirmed
 * length-limited turn. Map `--usage-file` and synthesize the trajectory
 * (Hermes keeps no jsonl — its transcript lives in `state.db`).
 */
export async function consumeHermes(
  handle: ProcessHandle,
  context: AttemptContext,
  secret: string,
  usageFilePath: string,
  limits: HermesProtocolLimits = DEFAULT_LIMITS,
  startData?: JsonValue,
  collectUsage?: () => Promise<void>,
  liveEventId?: string,
): Promise<SolveResult> {
  context.activity?.({ message: "Hermes is running", activity: false });
  limits = validatedLimits(limits);
  const sessionPath = join(context.paths.execution, "session.jsonl");
  const stderrPath = join(context.paths.execution, "stderr.log");
  const trajectory = new TrajectoryWriter(join(context.paths.execution, "trajectory.json"), context.key);
  // The trajectory must begin with a durable start event: the collection gate
  // reads the prefix back and rejects any other first sequence type.
  await trajectory.append("start", startData ?? { harness: "hermes", ...(context.prompt !== undefined && { prompt: redactText(context.prompt, secret) }) }, true);
  let session: FileHandle;
  try { session = await open(sessionPath, "a", 0o600); }
  catch (error) {
    await Promise.allSettled([handle.stop(100), trajectory.close()]);
    throw error;
  }
  let stopRequested = false;
  const requestStop = async (): Promise<void> => {
    if (stopRequested) return;
    stopRequested = true;
    try { await handle.stop(100); } catch { /* preserve the primary error */ }
  };
  const onAbort = (): void => { void requestStop(); };
  context.signal.addEventListener("abort", onAbort, { once: true });
  if (context.signal.aborted) void requestStop();

  const liveCalls = new Set<string>();
  const liveResults = new Set<string>();
  const accept = async (line: string): Promise<void> => {
    try {
      const value: unknown = JSON.parse(line);
      assertJsonValue(value);
      const observedEvent = liveTrajectoryEvent(value, secret);
      const event = { ...observedEvent, data: asRecord(externalizeMedia(observedEvent.data, context.paths.execution)) ?? observedEvent.data };
      const id = event.data.callId;
      const observed = event.type === "tool_call" ? liveCalls : event.type === "tool_result" ? liveResults : undefined;
      if (observed && typeof id === "string") {
        if (observed.has(id)) return;
        observed.add(id);
      }
      const evidence = { type: "trajectory_event", event: event.type, at: event.at, data: event.data };
      await session.appendFile(`${JSON.stringify(evidence)}\n`, "utf8");
      await trajectory.append("native_event", evidence);
      await appendLiveTrajectory(trajectory, event);
    } catch (error) {
      throw new HermesProtocolError("SOLVER_PROTOCOL_INVALID", "Cannot consume Hermes live trajectory event", { cause: error });
    }
  };
  const stdout = collectText(liveEventId === undefined ? handle.stdout : readLiveOutput(handle.stdout, liveEventId, limits.maxStdoutBytes, accept), limits.maxStdoutBytes);
  let snapshot: UsageSnapshot | undefined;
  const stderr = collectText(observePythonUsage(handle.stderr, value => { snapshot = value; }), limits.maxStderrBytes);
  try {
    const [exit, stderrText, stdoutText] = await Promise.all([handle.done, stderr, stdout]);
    await writeFile(stderrPath, stderrEvidence(stderrText, secret, limits.maxStderrBytes), { encoding: "utf8", mode: 0o600 });
    if (context.signal.aborted) throw context.signal.reason ?? new DOMException("cancelled", "AbortError");
    if (collectUsage && (exit.code === 0 || exit.code === 2)) await collectUsage();
    const { usage: native, truncatedFinalText, messages, nativeUsage } = await readUsageFile(usageFilePath, secret);
    const report = asRecord(nativeUsage);
    const calls = token(asRecord(report?.total_including_auxiliary ?? null)?.api_calls) ?? token(report?.api_calls);
    // The parent session can omit delegates. It is a lower bound, never
    // an extra ledger to add to the relay or a cap on its request count.
    const ledger = snapshot && calls != null && calls > snapshot.requests ? { ...snapshot, requests: calls } : snapshot;
    const result = withModelUsage({ finalText: "", usage: native }, ledger);
    const usage = result.usage;
    const record = {
      schemaVersion: 1,
      at: new Date().toISOString(),
      exitCode: exit.code,
      usage,
      ...(nativeUsage !== null && { nativeUsage }),
      ...(stdoutText.truncated ? { truncated: true } : {}),
    };
    for (const message of messages) {
      await session.appendFile(`${JSON.stringify(message)}\n`, "utf8");
      await trajectory.append("native_event", message);
      const native = asRecord(message);
      if (!native?.role || (native.role === "user" && native.content === context.prompt)) continue;
      const id = native.tool_call_id ?? native.toolCallId;
      if ((native.role === "tool" || native.role === "toolResult") && typeof id === "string" && liveResults.has(id)) {
        // Hermes can enrich the tool result between the execution hook and the model transcript.
        if (native.content !== undefined) await trajectory.append("tool_result_content", { callId: id, content: native.content });
        continue;
      }
      const remaining = transcriptMessage(native, liveCalls);
      if (remaining !== undefined) await trajectory.append("message", remaining);
      else if (native.usage && Array.isArray(native.tool_calls) && native.tool_calls.length === 1) {
        // A tool-only message was already rendered by the execution hook.
        const callId = asRecord(native.tool_calls[0] ?? null)?.id;
        if (typeof callId === "string") await trajectory.append("tool_call_usage", {
          callId, id: native.id ?? null, usage: native.usage,
        });
      }
    }
    await session.appendFile(`${JSON.stringify(record)}\n`, "utf8");
    await trajectory.append("native_event", record);
    await trajectory.append("usage", { ...usage, authoritative: !!snapshot });
    // Pinned Hermes uses exit 2 for typed partial turns. Only the Evaluator
    // runner's confirmed provider-length result permits that exit to be scored.
    const truncated = truncatedFinalText !== null;
    if ((exit.code !== 0 && !(exit.code === 2 && truncated)) || exit.signal !== null) {
      const evidence = redactText(stdoutText.text, secret).trim() || redactText(stderrText.text, secret).trim();
      throw new HermesProtocolError(
        "SOLVER_PROCESS_CRASHED",
        `hermes exited with code ${String(exit.code)} and signal ${String(exit.signal)}${evidence ? `: ${evidence.slice(0, 2000)}` : ""}`,
      );
    }
    const finalText = redactText(truncatedFinalText ?? stdoutText.text, secret);
    if (truncated) {
      const warning = { code: "SOLVER_OUTPUT_LIMIT" as const,
        message: "Hermes model output was truncated (finish_reason=length); continuing evaluation with the actual output." };
      context.warning?.(warning);
      await trajectory.append("warning", warning);
    }
    await trajectory.append("end", { status: "completed", finalText }, true);
    return snapshot || stderrText.truncated ? { ...result, finalText } : { finalText, usage };
  } catch (error) {
    await requestStop();
    const settled = await Promise.allSettled([stdout, stderr, handle.done]);
    const settledStderr = settled[1]?.status === "fulfilled" ? settled[1].value : { text: "", truncated: false };
    const settledStdout = settled[0]?.status === "fulfilled" ? settled[0].value : { text: "", truncated: false };
    await writeFile(stderrPath, stderrEvidence(settledStderr, secret, limits.maxStderrBytes), { encoding: "utf8", mode: 0o600 });
    const failure = context.signal.aborted
      ? context.signal.reason ?? new DOMException("cancelled", "AbortError")
      : error;
    try {
      await trajectory.append("error", {
        code: failure instanceof HermesProtocolError ? failure.code : "SOLVER_PROTOCOL_INVALID",
        message: redactText(errorMessage(failure), secret),
        ...(settledStdout.text.trim() ? { stdoutTail: redactText(settledStdout.text.trim(), secret).slice(0, 2000) } : {}),
      }, true);
    } catch {
      // The original process/protocol/cancellation failure stays authoritative.
    }
    throw failure;
  } finally {
    context.signal.removeEventListener("abort", onAbort);
    await Promise.allSettled([session.close(), trajectory.close()]);
  }
}
