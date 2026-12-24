import { validUsage } from "../../core/results/usage.js";
import type { Usage } from "../../core/contracts/result.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import type { ProcessHandle } from "../../core/contracts/environment.js";
import { literalArgs } from "./runtime.js";

export function parseInvocation(value: unknown) {
  const config = expectRecord(value === undefined ? {} : value, "custom.invocation");
  rejectUnknown(config, ["args", "input", "output", "modelEnv"], "custom.invocation");
  const args = literalArgs(config.args);
  const input = config.input === undefined ? (args.includes("{task}") ? "args" : "stdin") : config.input;
  const output = config.output === undefined ? "stdout" : config.output;
  if (!["args", "stdin", "json"].includes(String(input)) || typeof input !== "string")
    throw new TypeError("invocation.input must be stdin, json or args");
  if (args.filter((arg) => arg === "{task}").length !== (input === "args" ? 1 : 0))
    throw new TypeError("Use exactly one {task} argument with invocation.input args only");
  if (output !== "stdout" && output !== "json") throw new TypeError("invocation.output must be stdout or json");
  if (config.modelEnv !== undefined && typeof config.modelEnv !== "boolean")
    throw new TypeError("invocation.modelEnv must be a boolean");
  return { args, input, output, modelEnv: config.modelEnv === true };
}

async function collect(stream: AsyncIterable<Uint8Array>, keep: boolean) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (!keep) continue;
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new EvaluatorError("SOLVER_OUTPUT_LIMIT", "Custom stdout exceeds 4 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function customUsage(value: unknown): Usage {
  if (value && typeof value === "object" && "inputTokens" in value && "outputTokens" in value) {
    const { inputTokens, outputTokens } = value;
    if (typeof inputTokens === "number" && typeof outputTokens === "number"
      && [inputTokens, outputTokens, inputTokens + outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      const totalTokens = inputTokens + outputTokens;
      const usage = { ...value, totalTokens };
      if ((!("totalTokens" in value) || value.totalTokens === totalTokens) && validUsage(usage)) return usage;
    }
  }
  throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Expected nonnegative custom usage counters with a consistent total");
}

export async function consume(handle: ProcessHandle, format: string, signal: AbortSignal, secret?: string) {
  try {
    const [out, , exit] = await Promise.all([collect(handle.stdout, true), collect(handle.stderr, false), handle.done]);
    signal.throwIfAborted();
    if (exit.code !== 0)
      throw new EvaluatorError("SOLVER_PROCESS_CRASHED", "Custom program exited with " + (exit.code ?? exit.signal));
    let answer: unknown = out;
    let usage: Usage = { inputTokens: null, outputTokens: null, totalTokens: null };
    if (format === "json") {
      let result: unknown;
      try {
        result = JSON.parse(out);
      } catch {
        throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Expected JSON with finalText");
      }
      answer = result && typeof result === "object" && "finalText" in result ? result.finalText : undefined;
      if (result && typeof result === "object" && "usage" in result) usage = customUsage(result.usage);
    }
    if (typeof answer !== "string" || !answer.trim() ||
        (secret && (answer.includes(secret) || Object.keys(usage.modelUsage ?? {}).some(name => name.includes(secret)))))
      throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Expected a nonempty credential-free custom answer");
    const reported = usage.totalTokens !== null;
    return { finalText: answer.trim(), usage,
      ...(reported && { observations: { tokenAccounting: { source: "custom", complete: true } } }) };
  } catch (error) {
    await handle.stop(1000);
    signal.throwIfAborted();
    throw error;
  }
}
