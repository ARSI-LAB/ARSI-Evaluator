import { expect, test } from "vitest";
import type { ProcessHandle } from "../../src/core/contracts/environment.js";
import { consume as consumeCustom } from "../../src/runtimes/custom/protocol.js";

async function* bytes(value: string) { yield Buffer.from(value); }
function processOutput(events: unknown[], stderr = ""): ProcessHandle {
  return { stdout: bytes(events.map(event => JSON.stringify(event)).join("\n") + "\n"),
    stderr: bytes(stderr), done: Promise.resolve({ code: 0, signal: null }), async stop() {} };
}

const parent = { inputTokens: 400, outputTokens: 40, totalTokens: 440 };
const expected = { inputTokens: 600, outputTokens: 60, totalTokens: 660 };

test("Custom JSON accepts one inclusive usage record and rejects inconsistent counters", async () => {
  const run = (usage?: unknown) => consumeCustom(processOutput([{ finalText: "ok", usage }]), "json", AbortSignal.timeout(1000));
  expect((await run()).usage.totalTokens).toBeNull();
  expect((await run(expected)).usage).toEqual(expected);
  expect((await run({ inputTokens: 0, outputTokens: 0 })).usage.totalTokens).toBe(0);
  expect((await run({ ...expected, modelUsage: { partial: parent } })).usage.modelUsage).toEqual({ partial: parent });
  for (const bad of [null, {}, { ...expected, modelUsage: { x: { ...parent, totalTokens: 999 } } },
    { ...expected, modelUsage: { x: parent, y: parent } }, { ...parent, totalTokens: 500 }, { ...parent, outputTokens: -1 },
    { inputTokens: 2.5, outputTokens: 1 }, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }]) {
    await expect(run(bad)).rejects.toMatchObject({ code: "SOLVER_PROTOCOL_INVALID" });
  }
});
