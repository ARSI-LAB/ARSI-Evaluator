import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { AttemptContext } from "../../src/core/contracts/component.js";
import type { ExitResult, ProcessHandle } from "../../src/core/contracts/environment.js";

export function attemptFactory(
  roots: string[], prefix: string,
  key: AttemptContext["key"] = { runId: "run", unitId: "task", attemptId: "attempt" },
) {
  return async (signal = new AbortController().signal): Promise<AttemptContext> => {
    const root = await mkdtemp(join(tmpdir(), prefix));
    roots.push(root);
    return {
      key: { ...key },
      paths: { root, execution: root, validation: root, products: root },
      signal,
    };
  };
}

export async function* chunks(...values: Uint8Array[]) {
  yield* values;
}

export function processFactory(makeStderr: () => ProcessHandle["stderr"]) {
  return (stdout: ProcessHandle["stdout"], code = 0): ProcessHandle => ({
    stdout,
    stderr: makeStderr(),
    done: Promise.resolve({ code, signal: null }),
    stop: vi.fn(async () => {}),
  });
}

export const jsonl = (...events: object[]) => Buffer.from(events.map(event => JSON.stringify(event) + "\n").join(""));
export const message = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });

export async function expectCliAbort(
  attempt: (signal: AbortSignal) => Promise<AttemptContext>,
  makeHandle: () => ProcessHandle,
  consume: (handle: ProcessHandle, context: AttemptContext) => Promise<unknown>,
  getReason: () => DOMException,
  sessionMarker: string,
): Promise<void> {
  const controller = new AbortController();
  const context = await attempt(controller.signal);
  const { promise: done, resolve } = Promise.withResolvers<ExitResult>();
  const handle = makeHandle();
  handle.done = done;
  handle.stop = vi.fn(async () => { resolve({ code: null, signal: "SIGTERM" }); });
  const result = consume(handle, context);
  const reason = getReason();
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  expect(handle.stop).toHaveBeenCalledOnce();
  expect(await readFile(join(context.paths.execution, "session.jsonl"), "utf8")).toContain(sessionMarker);
}
