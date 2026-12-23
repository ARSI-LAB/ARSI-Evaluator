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

export async function consume(handle: ProcessHandle, format: string, signal: AbortSignal, secret?: string) {
  try {
    const [out, , exit] = await Promise.all([collect(handle.stdout, true), collect(handle.stderr, false), handle.done]);
    signal.throwIfAborted();
    if (exit.code !== 0)
      throw new EvaluatorError("SOLVER_PROCESS_CRASHED", "Custom program exited with " + (exit.code ?? exit.signal));
    let answer: unknown = out;
    if (format === "json") {
      try {
        answer = JSON.parse(out)?.finalText;
      } catch {
        throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Expected JSON with finalText");
      }
    }
    if (typeof answer !== "string" || !answer.trim() || (secret && answer.includes(secret)))
      throw new EvaluatorError("SOLVER_PROTOCOL_INVALID", "Expected a nonempty credential-free custom answer");
    return { finalText: answer.trim(), usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
  } catch (error) {
    await handle.stop(1000);
    signal.throwIfAborted();
    throw error;
  }
}
