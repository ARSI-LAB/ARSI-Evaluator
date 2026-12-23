import type { ErrorCode } from "../../core/errors/registry.js";
import type { CommandSpec, ProcessHandle } from "../../core/contracts/environment.js";

export class RuntimeError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "RuntimeError";
  }
}

export type StartCommand = (command: CommandSpec, signal: AbortSignal) => Promise<ProcessHandle>;

export async function cliOutput(start: StartCommand, command: CommandSpec, signal: AbortSignal): Promise<string> {
  const handle = await start(command, signal);
  async function collect(stream: AsyncIterable<Uint8Array>, maximum: number): Promise<string> {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const bytes of stream) {
      length += bytes.byteLength;
      if (length > maximum) throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "CLI output exceeded its size limit");
      chunks.push(Buffer.from(bytes));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const stdout = collect(handle.stdout, 1024 * 1024);
  const stderr = collect(handle.stderr, 1024 * 1024);
  try {
    const [out, diagnostic, exit] = await Promise.all([stdout, stderr, handle.done]);
    signal.throwIfAborted();
    if (exit.code !== 0 || exit.signal !== null)
      throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", diagnostic.trim() || `CLI exited ${exit.code ?? exit.signal}`);
    return out;
  } catch (error) {
    await handle.stop(100).catch(() => {});
    await Promise.allSettled([stdout, stderr, handle.done]);
    signal.throwIfAborted();
    throw error;
  }
}

export async function cliJson(start: StartCommand, command: CommandSpec, signal: AbortSignal): Promise<unknown> {
  const text = await cliOutput(start, command, signal);
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "CLI did not return one JSON response", { cause });
  }
}
