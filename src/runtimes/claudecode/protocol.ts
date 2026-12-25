import { sumDetails, usageDetails, validModels } from "../../core/results/usage.js";
import type { ProcessHandle } from "../../core/contracts/environment.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { Usage } from "../../core/contracts/result.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { JsonValue } from "../../core/contracts/task.js";
import { classifyError } from "../../core/errors/classify.js";
import { redactDiagnostic } from "../../core/errors/diagnostics.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { unsupportedToolPolicy } from "../shared/solver-tool-policy.js";
import { consumeCliJsonl, record, tokenCount, type CliEvent } from "../shared/cli-jsonl.js";

function usageFrom(value: JsonValue | undefined): Usage {
  const usage = record(value);
  const input = tokenCount(usage?.input_tokens);
  const cached = usage?.cache_read_input_tokens == null ? 0 : tokenCount(usage.cache_read_input_tokens);
  const written = usage?.cache_creation_input_tokens == null ? 0 : tokenCount(usage.cache_creation_input_tokens);
  const inputTokens = input === null || cached === null || written === null ? null : tokenCount(input + cached + written);
  const outputTokens = tokenCount(usage?.output_tokens);
  const totalTokens = inputTokens === null || outputTokens === null ? null : tokenCount(inputTokens + outputTokens);
  return { ...usageDetails(usage), inputTokens, outputTokens, totalTokens };
}

// Each indexed result has turn-local usage but modelUsage is a cumulative
// snapshot across models and tasks. Consume the last snapshot exactly once.
function modelTotals(value: JsonValue | undefined, secrets: readonly string[], unpriced: ReadonlySet<string>): Usage | undefined {
  const models = Object.entries(record(value) ?? {});
  const entries = new Map<string, Usage>();
  if (!models.length) return;
  let inputTokens = 0, outputTokens = 0;
  for (const [name, entry] of models) {
    const model = record(entry);
    const usage = usageFrom({
      input_tokens: model?.inputTokens ?? null, output_tokens: model?.outputTokens ?? null,
      cache_read_input_tokens: model?.cacheReadInputTokens ?? null,
      cache_creation_input_tokens: model?.cacheCreationInputTokens ?? null,
    });
    if (usage.inputTokens === null || usage.outputTokens === null) return;
    if (!unpriced.has(name) && typeof model?.costUSD === "number" && Number.isFinite(model.costUSD) && model.costUSD > 0)
      usage.costUsd = model.costUSD;
    entries.set(name, usage);
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }
  const modelUsage = Object.fromEntries(entries);
  if (Number.isSafeInteger(inputTokens + outputTokens)) return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
    ...sumDetails([...entries.values()]), ...(validModels(modelUsage) && !models.some(([name]) => secrets.some(secret => secret && name.includes(secret))) && { modelUsage }) };
}

export function consumeClaudeCode(
  handle: ProcessHandle, context: AttemptContext, secret: string | readonly string[], requiredWebTools: readonly string[] = [],
): Promise<SolveResult> {
  let result: CliEvent | undefined;
  let firstFailedResult: CliEvent | undefined;
  const turnUsages: Usage[] = [];
  const messages = new Map<string, Usage>();
  const unpriced = new Set<string>();
  const secrets = typeof secret === "string" ? [secret] : secret;
  return consumeCliJsonl(handle, context, secrets, {
    solver: "claudecode",
    label: "Claude Code",
    accept(event) {
      if (event.type === "assistant" || event.type === "user") context.activity?.({});
      if (event.type === "system" && event.subtype === "init" && typeof event.permissionMode === "string" && !["dontAsk", "bypassPermissions"].includes(event.permissionMode)) {
        unsupportedToolPolicy("claudecode", `CLI selected unexpected permission mode ${event.permissionMode}`);
      }
      if (requiredWebTools.length && event.type === "system" && event.subtype === "init") {
        const tools = Array.isArray(event.tools) ? event.tools : [];
        const missing = requiredWebTools.filter(name => !tools.includes(name));
        if (missing.length) {
          const settings = missing.map(name => name === "WebFetch" ? "webFetch: enabled" : "webSearch: enabled");
          unsupportedToolPolicy("claudecode", `${settings.join(", ")} requires ${missing.join(", ")}, but the CLI did not expose the requested tool for the selected model service`);
        }
      }
      if (event.type === "assistant") {
        const message = record(event.message);
        const usage = usageFrom(message?.usage);
        if (typeof message?.id === "string" && message.id && usage.totalTokens !== null) messages.set(message.id, usage);
      }
      if (event.type !== "result") return;
      if (result) {
        const previousIndex = tokenCount(result.result_index);
        const index = tokenCount(event.result_index);
        if (previousIndex === null || index !== previousIndex + 1) {
          throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Claude Code emitted duplicate or out-of-order result events");
        }
      }
      // The CLI can complete queued turns after its initial result. Each
      // indexed result accounts for work since the previous result.
      // costUSD is cumulative but costBasis only describes the latest
      // request. Once a default-rate guess is included it cannot be removed.
      for (const [name, entry] of Object.entries(record(event.modelUsage) ?? {})) {
        const basis = record(entry)?.costBasis;
        if (basis !== undefined && basis !== "list" && basis !== "managed") unpriced.add(name);
      }
      result = event;
      if (event.is_error !== false || event.subtype !== "success") firstFailedResult ??= event;
      turnUsages.push(usageFrom(event.usage));
    },
    interruptedUsage() {
      const models = modelTotals(result?.modelUsage, secrets, unpriced);
      if (models) return models;
      if (!messages.size) return;
      let inputTokens = 0, outputTokens = 0;
      for (const usage of messages.values()) {
        inputTokens += usage.inputTokens ?? 0;
        outputTokens += usage.outputTokens ?? 0;
      }
      const totalTokens = tokenCount(inputTokens + outputTokens);
      if (totalTokens !== null) return { inputTokens, outputTokens, totalTokens };
    },
    finish(exit, stderr) {
      if (firstFailedResult?.subtype === "error_max_turns") {
        throw new EvaluatorError("SOLVER_RESULT_INCOMPLETE", "Claude Code reached maxTurns before producing a final answer");
      }
      if (exit.code !== 0 || exit.signal !== null || firstFailedResult) {
        const diagnosticResult = firstFailedResult ?? result;
        const errors = Array.isArray(diagnosticResult?.errors) ? diagnosticResult.errors.filter(item => typeof item === "string").join("\n") : "";
        const resultText = typeof diagnosticResult?.result === "string" ? diagnosticResult.result : "";
        const diagnostic = redactDiagnostic(errors || resultText || stderr || `Claude Code exited with code ${exit.code} and signal ${exit.signal}`, secrets);
        const status = tokenCount(diagnosticResult?.api_error_status);
        const failure = classifyError(Object.assign(new Error(diagnostic), status === null ? {} : { status }), {
          phase: "execute", stage: "solve", service: "model", component: "claudecode", fallbackCode: diagnosticResult?.is_error ? "SOLVER_RESULT_INCOMPLETE" : "SOLVER_PROCESS_CRASHED",
        });
        throw new EvaluatorError(failure.code, failure.message, failure.details);
      }
      if (!result) throw new EvaluatorError("SOLVER_RESULT_INCOMPLETE", "Claude Code exited without a result event");
      if (typeof result.result !== "string") throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Claude Code result is missing its final text");
      const modelUsage = modelTotals(result.modelUsage, secrets, unpriced);
      if (modelUsage) return { finalText: result.result, usage: modelUsage,
        observations: { tokenAccounting: { source: "modelUsage", complete: true } } };
      const sum = (field: "inputTokens" | "outputTokens" | "totalTokens"): number | null => {
        let value = 0;
        for (const usage of turnUsages) {
          const tokens = usage[field];
          if (tokens === null) return null;
          value += tokens;
        }
        return tokenCount(value);
      };
      return { finalText: result.result,
        usage: { ...sumDetails(turnUsages), inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens") } };
    },
  });
}
