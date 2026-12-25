import type { TrajectoryWriter } from "../../core/artifacts/trajectory.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { validUsage } from "../../core/results/usage.js";
import type { ProcessHandle } from "../../core/contracts/environment.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import { classifyError } from "../../core/errors/classify.js";
import { redactDiagnostic } from "../../core/errors/diagnostics.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { cliUsage, consumeCliJsonl, record, type CliEvent } from "../shared/cli-jsonl.js";

// ZCode brackets a message with model.streaming events. Only the request
// notifications carry counters. An untyped session summary repeats them.
function zcodeSteps() {
  const seen = new Set<string>();
  const messages = new Set<string>();
  const active = new Set<string>();
  let owner: { key: string; session: string; turn: string; message?: string; finished?: boolean } | undefined;
  return async (event: Record<string, JsonValue>, writer: TrajectoryWriter): Promise<boolean | "fragment"> => {
    const payload = record(event.payload);
    if (!payload) return false;
    const { sessionId, turnId } = event;
    if (event.type === "session.updated") {
      const id = payload.requestId;
      if (typeof id !== "string" || !id) {
        if (payload.type === "model_request_started") owner = undefined;
        return payload.usage !== undefined;
      }
      const key = JSON.stringify([sessionId, turnId, id]);
      const matches = (payload.sessionId === undefined || payload.sessionId === sessionId) &&
        (payload.turnId === undefined || payload.turnId === turnId);
      if (payload.type === "model_request_started") {
        owner = !active.size && !seen.has(key) && matches && typeof sessionId === "string" && sessionId &&
          typeof turnId === "string" && turnId ? { key, session: sessionId, turn: turnId } : undefined;
        active.add(key);
        seen.add(key);
        return true;
      }
      if (payload.type !== "model_request_completed" && payload.type !== "model_request_failed") return false;
      if (!active.delete(key)) return true;
      const usage = cliUsage(payload.usage);
      const confirmed = owner?.key === key && owner.finished && matches && payload.type === "model_request_completed" &&
        usage.inputTokens != null && usage.outputTokens != null && validUsage(usage);
      await writer.append("model_step", { phase: "step_end", usage: confirmed ? usage : null });
      owner = undefined;
      return true;
    }
    if (event.type === "model.streaming") {
      const { assistantMessageId: id, kind } = payload;
      if (owner && (owner.session !== sessionId || owner.turn !== turnId || typeof id !== "string" || !id ||
          owner.finished || (kind === "start" ? !!owner.message : owner.message !== id))) owner = undefined;
      if (kind === "start") {
        const key = JSON.stringify([sessionId, turnId, id]);
        if (messages.has(key)) owner = undefined;
        messages.add(key);
        if (owner && typeof id === "string") owner.message = id;
        await writer.append("model_step", { phase: "step_start" });
      } else if (kind === "finish") {
        if (owner) owner.finished = true;
        else await writer.append("model_step", { phase: "step_end" });
      } else if (kind === "tool_call") {
        await writer.append("tool_call", { callId: payload.toolCallId ?? null, name: payload.toolName ?? "tool", input: payload.input ?? {} });
      } else if (kind === "text_delta" || kind === "reasoning_delta" || kind === "thinking_delta") {
        await writer.append(kind === "text_delta" ? "text" : "thinking", { text: payload.delta ?? "" });
        return "fragment";
      } else if (kind === "tool_input_delta") return "fragment";
      return true;
    }
    if (event.type === "tool.updated" && (payload.kind === "result" || payload.kind === "error")) {
      const failed = payload.kind === "error";
      const result = failed ? record(payload.error)?.message ?? payload.error : payload.result;
      await writer.append("tool_result", { callId: payload.toolCallId ?? null, result: result ?? "",
        isError: failed || record(result)?.success === false });
      return true;
    }
    return false;
  };
}

export function consumeZCode(handle: ProcessHandle, context: AttemptContext, secrets: readonly string[]): Promise<SolveResult> {
  let rootSession: string | undefined;
  let terminal: "success" | "failed" | undefined;
  let diagnostic = "";
  let result: CliEvent | undefined;
  return consumeCliJsonl(handle, context, secrets, {
    solver: "zcode",
    label: "ZCode",
    project: zcodeSteps(),
    accept(event) {
      if (result !== undefined) throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "ZCode emitted an event after its result");
      if (event.type === "result") {
        result = event;
        return;
      }
      if (/^(?:turn|model|tool)\./u.test(event.type)) context.activity?.({});
      if (event.type === "turn.started" && rootSession === undefined && typeof event.sessionId === "string") {
        rootSession = event.sessionId;
      }
      if (event.type === "turn.completed" || event.type === "turn.failed") {
        // The CLI multiplexes child sessions onto the root turn's JSONL stream.
        if (rootSession !== undefined && event.sessionId !== rootSession) return;
        if (terminal !== undefined) throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "ZCode emitted multiple terminal turn events");
        const payload = record(event.payload);
        terminal = event.type === "turn.completed" && payload?.resultType === "success" ? "success" : "failed";
        const message = record(payload?.error)?.message ?? payload?.message;
        if (typeof message === "string") diagnostic = redactDiagnostic(message, secrets);
      }
    },
    finish(exit, stderr) {
      if (terminal === "failed" || exit.code !== 0 || exit.signal !== null) {
        const fallbackCode = terminal === "failed" ? "SOLVER_RESULT_INCOMPLETE" : "SOLVER_PROCESS_CRASHED";
        const failure = classifyError(new Error(diagnostic || stderr || "ZCode did not complete its turn"), {
          phase: "execute", stage: "solve", service: "model", component: "zcode", fallbackCode,
        });
        throw new EvaluatorError(failure.code, failure.message, failure.details);
      }
      if (terminal !== "success" || !result) {
        throw new EvaluatorError("SOLVER_RESULT_INCOMPLETE", "ZCode exited without a successful turn and result");
      }
      if (typeof result.response !== "string") {
        throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "ZCode result is missing its response");
      }
      return { finalText: result.response, usage: cliUsage(result.usage) };
    },
  });
}
