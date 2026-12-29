import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptContext, ExitResult, ProcessHandle } from "../../src/index.js";

export function protocolFixture(roots: string[], prefix: string, emptyChunk: "skip" | "emit") {
  async function context(name: string, signal = new AbortController().signal): Promise<AttemptContext> {
    const root = await mkdtemp(join(tmpdir(), `${prefix}-${name}-`));
    roots.push(root);
    const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
    await Promise.all(Object.values(paths).map(path => mkdir(path, { recursive: true })));
    return { key: { runId: "run", unitId: name, attemptId: "attempt" }, paths, signal };
  }

  async function* bytes(value: string): AsyncIterable<Uint8Array> {
    if (value || emptyChunk === "emit") yield Buffer.from(value, "utf8");
  }

  function processHandle(options: { stdout?: string; stderr?: string; code?: number | null; signal?: string | null } = {}) {
    let stopped = 0;
    const handle: ProcessHandle = {
      stdout: bytes(options.stdout ?? ""),
      stderr: bytes(options.stderr ?? ""),
      done: Promise.resolve({ code: options.code ?? 0, signal: options.signal ?? null }),
      async stop() { stopped++; },
    };
    return { handle, stopped: () => stopped };
  }

  function pendingProcess(partial: string) {
    const release = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<ExitResult>();
    let stopped = 0;
    const handle: ProcessHandle = {
      stdout: (async function* () {
        yield Buffer.from(partial, "utf8");
        await release.promise;
      })(),
      stderr: bytes("partial stderr"),
      done: exited.promise,
      async stop() {
        stopped++;
        release.resolve();
        exited.resolve({ code: null, signal: "SIGTERM" });
      },
    };
    return { handle, stopped: () => stopped };
  }

  return { context, processHandle, pendingProcess };
}
