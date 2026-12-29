import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { expectRecord } from "../../../core/validation/input.js";

// This process belongs to the run, never to the first point's transient
// workspace. The recommendation benchmark requires local, serial execution.
function startClient(python: string, runner: string) {
  const child = spawn(python, ["-B", runner, "--worker"], {
    cwd: dirname(runner), env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    windowsHide: true, stdio: "pipe",
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "", id = 0;
  let error: Error | undefined;
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  child.on("error", cause => { error = cause; });
  child.stdin.on("error", kill);
  const closed = new Promise<boolean>(resolve => child.once("close", code => resolve(code === 0)));

  return {
    async measure(config: object, signal: AbortSignal, failure: (diagnostic: string) => Error) {
      signal.throwIfAborted();
      signal.addEventListener("abort", kill, { once: true });
      try {
        child.stdin.write(JSON.stringify({ id: ++id, config }) + "\n");
        const line = await lines.next();
        signal.throwIfAborted();
        if (line.done) {
          await closed;
          throw error ?? failure(stderr);
        }
        let message: unknown;
        try {
          message = JSON.parse(line.value);
        } catch {
          throw new Error("Malformed GR worker reply");
        }
        const reply = expectRecord(message, "GR worker reply");
        if (reply.id !== id) throw new Error("Mismatched GR measurement reply");
        return expectRecord(reply.result, "GR terminal evidence");
      } finally {
        signal.removeEventListener("abort", kill);
      }
    },
    async stop() {
      kill();
      await closed;
    },
    async close(signal: AbortSignal) {
      child.stdin.end();
      if (signal.aborted) kill();
      signal.addEventListener("abort", kill, { once: true });
      try {
        if (!await closed) throw error ?? new Error("GR worker did not exit cleanly");
      } finally {
        signal.removeEventListener("abort", kill);
      }
    },
  };
}

export class RecommendationWorker {
  private client: ReturnType<typeof startClient> | undefined;

  constructor(private readonly python: string, private readonly runner: string) {}

  async measure(config: object, signal: AbortSignal, failure: (diagnostic: string) => Error) {
    signal.throwIfAborted();
    const client = this.client ??= startClient(this.python, this.runner);
    try {
      return await client.measure(config, signal, failure);
    } catch (error) {
      // Do not replay a failed measurement. A later point starts from scratch.
      await client.stop();
      this.client = undefined;
      signal.throwIfAborted();
      throw error;
    }
  }

  async close(signal: AbortSignal) {
    await this.client?.close(signal);
    this.client = undefined;
  }
}
