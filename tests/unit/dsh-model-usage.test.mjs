import { expect, test } from "vitest";
import { observeUsage } from "../../src/runtimes/dsh/assets/usage.mjs";

test("DSH meters nested and parallel LLM streams, including attempts outside the headless session", async () => {
  const checkpoints = [];
  let intercept;
  observeUsage({ on(name, callback) {
    expect(name).toBe("llm/stream");
    intercept = callback;
  } }, state => checkpoints.push(state));
  async function call(chunks) {
    const output = [];
    for await (const chunk of intercept({}, async function* () { yield* chunks; })) output.push(chunk);
    expect(output).toEqual(chunks);
  }
  const sample = { type: "usage", usage: { inputTokens: 70, cacheReadTokens: 20, cacheWriteTokens: 10, outputTokens: 10 } };
  await Promise.all([
    call([sample, sample]),
    call([{ type: "usage", usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } }]),
    call([{ type: "usage", usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 } }]),
  ]);
  expect(checkpoints.at(-1)).toEqual({ requests: 3, reported: 3,
    usage: { inputTokens: 600, outputTokens: 60, totalTokens: 660 } });
  await call([{ type: "finish", reason: { kind: "error" } }]);
  expect(checkpoints.at(-1)).toMatchObject({ requests: 4, reported: 3, usage: { totalTokens: 660 } });
});

test("DSH checkpoints a child before returning its usage, even if the consumer stops there", async () => {
  const states = [];
  const intercept = observeUsage({ on: (_, handler) => handler }, state => states.push(state));
  const child = intercept({}, async function* () {
    yield { type: "text" };
    for (const outputTokens of [1, 20, 20]) yield { type: "usage", usage: { inputTokens: 200, outputTokens } };
  });
  await child.next();
  expect(states.at(-1)).toMatchObject({ requests: 1, reported: 0 });
  for (const totalTokens of [201, 220, 220]) {
    await child.next();
    expect(states.at(-1)).toMatchObject({ requests: 1, reported: 1, usage: { totalTokens } });
  }
  await child.return();
  expect(states.at(-1).usage.totalTokens).toBe(220);
});

test("DSH replaces repeated cache and reasoning samples, preserving explicit zero", async () => {
  const states = [];
  const intercept = observeUsage({ on: (_, handler) => handler }, state => states.push(state));
  const stream = intercept({}, async function* () {
    for (const reasoningTokens of [1, 4, 4])
      yield { type: "usage", usage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens } };
  });
  for await (const chunk of stream) expect(chunk.type).toBe("usage");
  expect(states.at(-1).usage).toEqual({ inputTokens: 100, outputTokens: 10, totalTokens: 110,
    cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 4 });
});
