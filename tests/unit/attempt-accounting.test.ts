import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { collectAttemptAccounting } from "../../src/domains/harness/execution/attempt-accounting.js";
import { fixtureTrajectory, storeKey } from "../fixtures/results/store-fixture.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "attempt-accounting-"));
  directories.push(root);
  await mkdir(join(root, "agent"));
  const key = storeKey;
  const save = async (steps: Record<string, number>[], totals = {}, complete = true) => {
    const doc = JSON.parse(fixtureTrajectory(steps.map((_, i) => i + 1), key));
    doc.extra.complete = complete;
    doc.extra.status = complete ? "completed" : "running";
    for (const [i, metrics] of steps.entries()) doc.steps[i].metrics = metrics;
    Object.assign(doc.final_metrics, totals);
    await writeFile(join(root, "agent/trajectory.json"), JSON.stringify(doc));
  };
  const read = async (complete = true) => {
    const record: Parameters<typeof collectAttemptAccounting>[1] = { key, solve: complete
      ? { usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 } } : null };
    await collectAttemptAccounting(root, record);
    return record.accounting;
  };
  return { save, read, root };
}

test("an interrupted ATIF checkpoint retains observed provider usage without guessing unobserved costs", async () => {
  const { read, save } = await fixture();
  await save([{ prompt_tokens: 12, completion_tokens: 20, cost_usd: 0.01 }], {}, false);
  expect(await read(false)).toEqual({ usage: { inputTokens: 12, outputTokens: 20, totalTokens: 32 },
    cost: 0.01, currency: "USD", complete: false });
});

test("missing or malformed trajectories cannot supply usage", async () => {
  const { read, root } = await fixture();
  const unknown = { usage: { inputTokens: null, outputTokens: null, totalTokens: null }, cost: null, complete: false };
  expect(await read(false)).toMatchObject(unknown);
  await writeFile(join(root, "agent/trajectory.json"), '{"schemaVersion":1,"type":"usage","data":{"totalTokens":999}}\n');
  expect(await read(false)).toMatchObject(unknown);
});

test.each([true, false])("cumulative ATIF totals include compaction without double-counting calls (complete=%s)", async complete => {
  const { read, save } = await fixture();
  await save([{ prompt_tokens: 15, completion_tokens: 20, cost_usd: 0.01 },
    { prompt_tokens: 5, completion_tokens: 6, cost_usd: 0.02 }],
  { total_prompt_tokens: 120, total_completion_tokens: 56, total_cost_usd: 0.05, extra: { total_tokens: 176 } }, complete);
  expect(await read(complete)).toEqual({ usage: { inputTokens: 120, outputTokens: 56, totalTokens: 176 },
    cost: 0.05, currency: "USD", complete });
});

test("accounting retains all calls when the final context is smaller and accepts aggregate-only usage", async () => {
  const { read, save } = await fixture();
  await save([{ prompt_tokens: 10, completion_tokens: 20 }, { prompt_tokens: 5, completion_tokens: 6 }],
    { total_prompt_tokens: 5, total_completion_tokens: 6 });
  expect((await read())?.usage).toEqual({ inputTokens: 15, outputTokens: 26, totalTokens: 41 });
  await save([{}, {}]);
  expect((await read())?.usage).toEqual({ inputTokens: 5, outputTokens: 6, totalTokens: 11 });
});
