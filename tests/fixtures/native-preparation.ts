import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import type { ProcessHandle } from "../../src/core/contracts/environment.js";

export const model = {
  name: "gpt-fake",
  endpoint: "http://model-endpoint.example:8080/v1",
  provider: null,
  api: "openai-completions",
} as const;

export function fakeHandle(output: { stdout?: string }): ProcessHandle {
  const bytes = output.stdout === undefined ? [] : [new TextEncoder().encode(output.stdout)];
  async function* stdout() {
    for (const chunk of bytes) yield chunk;
  }
  async function* stderr() {}
  return {
    stdout: stdout(),
    stderr: stderr(),
    done: Promise.resolve({ code: 0, signal: null }),
    stop: async () => {},
  };
}

export function sessionDefaults() {
  return {
    download: async () => {
      throw new Error("download must not be called");
    },
    exportState: async () => {
      throw new Error("exportState must not be called");
    },
    restoreState: async () => {
      throw new Error("restoreState must not be called");
    },
    dispose: async () => {},
  };
}

export function preparationContext() {
  const signal = new AbortController().signal;
  function attemptContext(paths: { root: string; execution: string }): AttemptContext {
    return {
      key: { runId: "run-1", unitId: "test:0", attemptId: "attempt-1" },
      paths: { ...paths, validation: join(paths.root, "verifier"), products: join(paths.root, "artifacts") },
      signal,
    };
  }
  return { signal, attemptContext };
}

export async function agentPaths(prefix: string): Promise<{ root: string; execution: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const agent = join(root, "agent");
  await mkdir(agent, { recursive: true });
  return { root, execution: agent };
}
