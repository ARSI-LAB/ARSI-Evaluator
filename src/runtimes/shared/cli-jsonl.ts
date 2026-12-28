import { readUsageCheckpoint, usageSnapshot, withModelUsage, type UsageSnapshot } from "./model-usage.js";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isModelRequest } from "../../core/artifacts/request-observations.js";
import type { ModelObserver } from "../../core/contracts/observations.js";
import { usageDetails } from "../../core/results/usage.js";
import type { Usage } from "../../core/contracts/result.js";
import { TrajectoryWriter } from "../../core/artifacts/trajectory.js";
import type { ExitResult, ProcessHandle } from "../../core/contracts/environment.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { redactDiagnostic, redactEvidence } from "../../core/errors/diagnostics.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { redactCredentials } from "../../core/validation/credentials.js";
import { assertJsonValue } from "../../core/validation/input.js";

const MAX_STDERR_BYTES = 1024 * 1024;

export function record(value: JsonValue | undefined): { [key: string]: JsonValue } | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  return undefined;
}

/** Native fallback for CLIs whose input and output already include cache and reasoning. */
export function cliUsage(value: JsonValue | undefined): Usage {
  const usage = record(value);
  const inputTokens = tokenCount(usage?.inputTokens ?? usage?.input_tokens);
  const outputTokens = tokenCount(usage?.outputTokens ?? usage?.output_tokens);
  const totalTokens = inputTokens === null || outputTokens === null
    ? tokenCount(usage?.totalTokens ?? usage?.total_tokens)
    : tokenCount(inputTokens + outputTokens);
  return { ...usageDetails(usage), inputTokens, outputTokens, totalTokens };
}

export function tokenCount(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export type CliEvent = Record<string, JsonValue> & { type: string };

function parseEvent(line: string, label: string): CliEvent {
  try {
    const value: unknown = JSON.parse(line);
    assertJsonValue(value);
    const event = record(value);
    if (event && typeof event.type === "string" && event.type !== "") return { ...event, type: event.type };
  } catch {
    // JSON parse errors can embed the unredacted line in their message.
  }
  throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", `${label} stdout contains an invalid JSONL event`);
}

async function readEvents(
  source: ProcessHandle["stdout"],
  label: string,
  accept: (event: CliEvent) => Promise<void>,
): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (chunk?: Uint8Array) => {
    try { return decoder.decode(chunk, { stream: chunk !== undefined }); }
    catch { throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", `${label} stdout is not valid UTF-8`); }
  };
  const pending: string[] = [];
  for await (const chunk of source) {
    const lines = decode(chunk).split("\n");
    const tail = lines.pop();
    for (const line of lines) {
      if (pending.length === 0) {
        await accept(parseEvent(line, label));
      } else {
        pending.push(line);
        const event = parseEvent(pending.join(""), label);
        pending.length = 0;
        await accept(event);
      }
    }
    if (tail) pending.push(tail);
  }
  if (decode() !== "" || pending.length > 0) {
    throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", `${label} stdout ended with an incomplete JSONL record`);
  }
}

// Strip the relay's ASCII frames before decoding diagnostic UTF-8 or counting
// stderr bytes. Reads may split a frame, a secret or a multibyte character.
export async function* diagnosticBytes(source: ProcessHandle["stderr"], observe?: ModelObserver,
  runtime?: AttemptContext["observeRuntime"]): AsyncGenerator<Uint8Array> {
  const marker = Buffer.from("\x1eARSI1");
  let pending: Buffer | undefined;
  for await (const chunk of source) {
    if (!pending && !chunk.includes(0x1e)) { yield chunk; continue; }
    let bytes = pending ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    pending = undefined;
    while (bytes.length) {
      const start = bytes.indexOf(0x1e);
      if (start < 0) { yield bytes; break; }
      if (start) yield bytes.subarray(0, start);
      bytes = bytes.subarray(start);
      const n = Math.min(bytes.length, marker.length);
      if (!bytes.subarray(0, n).equals(marker.subarray(0, n))) {
        yield bytes.subarray(0, 1);
        bytes = bytes.subarray(1);
        continue;
      }
      const end = bytes.indexOf(0x1f, marker.length);
      if (end < 0 && bytes.length <= 2048) { pending = Buffer.from(bytes); break; }
      if (end < 0 || end > 2048) {
        yield bytes.subarray(0, 1);
        bytes = bytes.subarray(1);
        continue;
      }
      try {
        const data: unknown = JSON.parse(bytes.toString("utf8", marker.length, end));
        if (isModelRequest(data) && data.source === "relay") observe?.(data);
        else if (runtime) {
          assertJsonValue(data);
          const summary = record(record(data)?.codexSkills);
          if (summary) for (const field of ["builtin", "plugin", "selected", "task", "workspace", "excluded", "invalidExternal"]) {
            const count = summary[field];
            if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) continue;
            const fact = field === "excluded" ? "excluded" : field === "invalidExternal" ? "invalid" : "discovered";
            runtime({ kind: "inventory", source: "codex", type: "skill", count, fact,
              scope: fact !== "discovered" ? "unknown" : field === "selected" ? "user" : field });
          }
        }
      } catch { /* Optional diagnostic frame. Never interpret it as an agent failure. */ }
      bytes = bytes.subarray(end + 1);
    }
  }
  if (pending && pending.length < marker.length) yield pending;
}

async function saveStderr(source: ProcessHandle["stderr"], file: FileHandle, secrets: readonly string[], label: string,
  observe?: ModelObserver, runtime?: AttemptContext["observeRuntime"]): Promise<string> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let bytes = 0;
  let tail = "";
  const write = async (text: string) => {
    const safe = redactDiagnostic(text, secrets);
    tail = (tail + safe).slice(-4096);
    await file.appendFile(safe, "utf8");
  };
  for await (const chunk of diagnosticBytes(source, observe, runtime)) {
    bytes += chunk.byteLength;
    if (bytes > MAX_STDERR_BYTES) continue;
    pending += decoder.write(Buffer.from(chunk));
    const newline = pending.lastIndexOf("\n");
    if (newline < 0) continue;
    await write(pending.slice(0, newline + 1));
    pending = pending.slice(newline + 1);
  }
  if (bytes > MAX_STDERR_BYTES) await write(`[${label} stderr truncated after 1 MiB]\n`);
  else await write(pending + decoder.end());
  return tail.trim();
}

type CliProtocol = {
  solver: string;
  label: string;
  accept(event: CliEvent): void;
  /** A fragment is already represented in the message and the ordered session log. */
  project?(event: Record<string, JsonValue>, writer: TrajectoryWriter): Promise<boolean | "fragment">;
  interruptedUsage?(): SolveResult["usage"] | undefined;
  finish(exit: ExitResult, stderr: string): SolveResult;
};

// Qwen ACP brackets each request and sends its counters in the immediately
// following empty chunk. Interleaved requests have no unique step owner.
function qwenSteps(writer: TrajectoryWriter) {
  const active = new Set<string>();
  const seen = new Set<string>();
  let owner: { id: string; session: string; child: boolean; ended: boolean } | undefined;
  return async (params: ReturnType<typeof record>, update: ReturnType<typeof record>) => {
    const meta = record(update?._meta);
    const lifecycle = record(meta?.executionLifecycle);
    const session = params?.sessionId;
    const id = lifecycle?.executionId;
    const marker = update?.sessionUpdate === "agent_message_chunk" && record(update.content)?.text === "";
    if (owner?.ended || (owner && session !== owner.session)) {
      const match = owner.ended && marker && session === owner.session &&
        owner.child === (typeof meta?.parentToolCallId === "string");
      await writer.append("model_step", { phase: "step_end", usage: match ? meta?.usage ?? null : null });
      owner = undefined;
    }
    if (marker && lifecycle?.kind === "request" && typeof id === "string" && id) {
      if (lifecycle.phase === "started") {
        if (owner) {
          await writer.append("model_step", { phase: "step_end" });
          owner = undefined;
        }
        if (!active.size && !seen.has(id) && typeof session === "string" && lifecycle.sessionId === session) {
          owner = { id, session, child: typeof lifecycle.subagentId === "string", ended: false };
          await writer.append("model_step", { phase: "step_start" });
        }
        active.add(id);
        seen.add(id);
      } else if (lifecycle.phase === "ended") {
        active.delete(id);
        if (owner?.id === id) {
          if (lifecycle.outcome === "success") owner.ended = true;
          else {
            await writer.append("model_step", { phase: "step_end" });
            owner = undefined;
          }
        }
      }
    }
    return marker && !!(lifecycle || meta?.usage);
  };
}

/** Keep the full native record in session.jsonl and publish its conversation semantics in ATIF. */
async function writeCliEvent(
  writer: TrajectoryWriter, type: string, safe: JsonValue, qwen: ReturnType<typeof qwenSteps> | undefined,
  deferUsage: boolean, project: CliProtocol["project"],
): Promise<void> {
  const event = record(safe);
  const message = record(event?.message);
  const params = record(message?.params);
  const update = record(params?.update);
  const item = record(event?.item);
  // session.jsonl is the ordered protocol log. Avoid copying progress-only
  // frames into either ATIF system steps or the embedded event list.
  if (type === "claudecode.system" && event?.subtype === "thinking_tokens") return;
  if (update?.sessionUpdate === "tool_call_update" && update.rawInput === undefined && update.rawOutput === undefined &&
      (update.status === undefined || update.status === "in_progress")) return;
  if (type === "minimaxcode.item.updated" && item?.type === "tool_call" &&
      record(item.toolCall)?.input === undefined && record(item.toolCall)?.output === undefined) return;
  if (type.startsWith("minimaxcode.item.") && (item?.type === "agent_message" || item?.type === "reasoning") &&
      typeof item.id === "string" && item.id) {
    await writer.append("message_part", { id: item.id, thinking: item.type === "reasoning",
      delta: item.contentDelta ?? "", content: item.text ?? item.content ?? null, usage: item.usage ?? null });
    return;
  }
  const projected = event && await project?.(event, writer);
  if (projected !== "fragment") await writer.append("native_event", safe);
  if (projected) return;
  if (message && (event?.type === "assistant" || event?.type === "user")) {
    const usage = record(message.usage);
    // CodeBuddy wraps OpenAI's inclusive prompt count in an Anthropic-shaped message.
    const inclusive = type === "codebuddy.assistant" && usage && usage.input_tokens !== undefined;
    // CodeBuddy fills absent OpenAI cache writes with a synthetic zero.
    if (inclusive && usage.cache_creation_input_tokens === 0) delete usage.cache_creation_input_tokens;
    await writer.append("message", { ...message, role: event.type,
      ...(deferUsage && { usage: null, deferUsage: true }),
      ...(inclusive && { usage: { ...usage, inputTokens: usage.input_tokens ?? null } }) });
    return;
  }
  if (qwen && await qwen(params, update)) return;
  if (update?.sessionUpdate === "agent_message_chunk" || update?.sessionUpdate === "agent_thought_chunk") {
    await writer.append(update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking", { text: record(update.content)?.text ?? "" });
    return;
  }
  if (update?.sessionUpdate === "tool_call") {
    await writer.append("tool_call", { callId: update.toolCallId ?? null, tool: update.title ?? update.kind ?? "tool", input: update.rawInput ?? {} });
    return;
  }
  if (update?.sessionUpdate === "tool_call_update" && update.rawInput !== undefined) {
    await writer.append("tool_call", { callId: update.toolCallId ?? null, name: update.title ?? "tool", input: update.rawInput });
  }
  if (update?.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
    const blocks = Array.isArray(update.content) ? update.content.map(block => record(block)?.content ?? block) : update.content;
    const output = update.rawOutput;
    await writer.append("tool_result", { callId: update.toolCallId ?? null, status: update.status === "failed" ? "error" : "completed",
      result: output === "" || output == null ? blocks ?? "" : output });
    return;
  }
  if (update?.sessionUpdate === "tool_call_update" && update.rawInput !== undefined) return;
  if (item?.type === "tool_call" && (event?.type === "item.started" || event?.type === "item.updated" || event?.type === "item.completed")) {
    const tool = record(item.toolCall);
    if (tool) {
      await writer.append("tool_call", { callId: tool.id ?? item.id ?? null, name: tool.name ?? "tool",
        ...(tool.input !== undefined && { input: tool.input }) });
      if (event.type === "item.completed" && tool.output !== undefined) {
        await writer.append("tool_result", { callId: tool.id ?? item.id ?? null, result: tool.output,
          isError: record(tool.output)?.isError === true || tool.status === "failed" });
      }
      return;
    }
  }
  if (item && (event?.type === "item.started" || event?.type === "item.completed")) {
    if (item.type === "agent_message" || item.type === "reasoning") {
      if (event.type === "item.completed") {
        if (item.type === "agent_message") await writer.append("message", {
          role: "assistant", content: item.text ?? item.content ?? "", id: item.id ?? null, usage: item.usage ?? null,
        });
        else await writer.append("thinking", { text: item.text ?? "" });
      }
      return;
    }
    if (item.type === "command_execution" || item.type === "mcp_tool_call") {
      await writer.append("tool_call", { ...item, name: item.tool ?? (item.arguments !== undefined ? item.command : undefined) ?? item.type, arguments: item.arguments ?? { command: item.command ?? "" } });
      if (event.type === "item.completed") await writer.append("tool_result", { ...item,
        isError: item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0),
        result: item.aggregated_output ?? item.result ?? "" });
      return;
    }
  }
  await writer.append(type, safe);
}

export async function consumeCliJsonl(
  handle: ProcessHandle, context: AttemptContext, secrets: readonly string[], protocol: CliProtocol,
): Promise<SolveResult> {
  const { signal, paths, key } = context;
  const trajectory = new TrajectoryWriter(join(paths.execution, "trajectory.json"), key);
  let session: FileHandle | undefined;
  let stderr: FileHandle | undefined;
  let snapshot: UsageSnapshot | undefined;
  let pending: Promise<unknown>[] = [handle.done];
  // Observe rejection even if opening the attempt's evidence fails or takes time.
  void handle.done.catch(() => {});
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= handle.stop(500).catch(() => {});
  const onAbort = () => { void stop(); };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    session = await open(join(paths.execution, "session.jsonl"), "a", 0o600);
    stderr = await open(join(paths.execution, "stderr.log"), "a", 0o600);
    await trajectory.append("start", redactEvidence({ solver: protocol.solver, ...(context.modelName && { model: context.modelName }), ...(context.prompt !== undefined && { prompt: context.prompt }) }, secrets));
    const sessionLog = session;
    const qwen = protocol.solver === "qwencode" ? qwenSteps(trajectory) : undefined;
    let hasSnapshot = false;
    let deferUsage = false;
    const stdout = readEvents(handle.stdout, protocol.label, async event => {
      const safe = redactEvidence(event, secrets);
      await sessionLog.appendFile(`${JSON.stringify(safe)}\n`, "utf8");
      if (event.type === "evaluator.defer_message_usage") {
        deferUsage = true;
        return;
      }
      if (deferUsage && event.type === "evaluator.message_usage") {
        await trajectory.append("message_usage", safe);
        return;
      }
      if (event.type === "evaluator.model_usage") {
        hasSnapshot = true;
        snapshot = usageSnapshot(safe);
        // Retain completed calls even when the CLI exits without a final answer.
        if (snapshot?.reported || snapshot?.provisional)
          await trajectory.append("usage", { ...snapshot.usage, authoritative: true }, true);
        return;
      }
      await writeCliEvent(trajectory, `${protocol.solver}.${redactDiagnostic(event.type, secrets)}`, safe, qwen, deferUsage, protocol.project);
      protocol.accept(event);
    });
    const stderrOutput = saveStderr(handle.stderr, stderr, secrets, protocol.label, context.observeModelRequest, protocol.solver === "codex" ? context.observeRuntime : undefined);
    pending = [handle.done, stdout, stderrOutput];
    const [exit, , stderrTail] = await Promise.all([handle.done, stdout, stderrOutput]);
    signal.throwIfAborted();
    const native = protocol.finish(exit, stderrTail);
    const result = hasSnapshot ? withModelUsage(native, snapshot) : native;
    const finalText = redactCredentials(result.finalText, secrets);
    await trajectory.append("usage", { ...result.usage, authoritative: !!result.observations });
    await trajectory.append("end", { status: "completed", finalText }, true);
    return { ...result, finalText };
  } catch (error) {
    await stop();
    await Promise.allSettled(pending);
    const recovered = await interruptedCliUsage(paths.root, snapshot, protocol.interruptedUsage?.());
    if (recovered?.totalTokens != null) {
      await trajectory.append("usage", { ...recovered, authoritative: true, recovered: true }, true).catch(() => {});
    }
    const failure = signal.aborted ? signal.reason : error;
    const message = redactDiagnostic(failure instanceof Error ? failure.message : String(failure), secrets);
    await trajectory.append("error", { message }, true).catch(() => {});
    throw failure;
  } finally {
    signal.removeEventListener("abort", onAbort);
    await Promise.all([session?.close(), stderr?.close(), trajectory.close()]);
  }
}

/** Called after the process and both output streams have stopped. The
 * checkpoint and the final control record cover the same relay requests. */
async function interruptedCliUsage(
  root: string, snapshot: UsageSnapshot | undefined, native: Usage | undefined,
): Promise<Partial<Usage> | undefined> {
  if (snapshot?.requests && snapshot.requests === snapshot.reported) return snapshot.usage;
  const checkpoint = await readUsageCheckpoint(root);
  if (checkpoint && checkpoint.requests >= (snapshot?.requests ?? 0)) {
    if (checkpoint.requests === checkpoint.reported) {
      // The in-memory record can identify models. The numeric file cannot.
      if (snapshot && snapshot.usage.inputTokens === checkpoint.usage.inputTokens &&
          snapshot.usage.outputTokens === checkpoint.usage.outputTokens) return snapshot.usage;
      return checkpoint.usage;
    }
    if ((checkpoint.usage.totalTokens ?? -1) > (snapshot?.usage.totalTokens ?? -1)) snapshot = checkpoint;
  }
  if ((native?.totalTokens ?? -1) > (snapshot?.usage.totalTokens ?? -1)) return native;
  return snapshot?.usage;
}
