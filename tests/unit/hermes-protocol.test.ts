import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AttemptContext, ProcessHandle } from "../../src/index.js";
import { consumeHermes } from "../../src/runtimes/hermes/protocol.js";
import type { AtifTrajectory } from "../../src/core/artifacts/atif.js";

const roots: string[] = [];

async function context(name: string, signal = new AbortController().signal): Promise<AttemptContext> {
  const root = await mkdtemp(join(tmpdir(), `hermes-protocol-${name}-`));
  roots.push(root);
  const paths = { root, execution: join(root, "agent"), validation: join(root, "verifier"), products: join(root, "artifacts") };
  await Promise.all(Object.values(paths).map(path => mkdir(path, { recursive: true })));
  return { key: { runId: "run", unitId: name, attemptId: "attempt" }, paths, signal };
}

async function* bytes(value: string, cuts: number[] = []): AsyncIterable<Uint8Array> {
  let offset = 0;
  for (const length of cuts) {
    yield Buffer.from(value.slice(offset, offset + length), "utf8");
    offset += length;
  }
  if (offset < value.length) yield Buffer.from(value.slice(offset), "utf8");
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

async function writeUsage(root: string, value: unknown): Promise<string> {
  const target = join(root, "usage.json");
  await writeFile(target, JSON.stringify(value));
  return target;
}

async function evidence(value: AttemptContext) {
  const session = await readFile(join(value.paths.execution, "session.jsonl"), "utf8");
  const trajectoryText = await readFile(join(value.paths.execution, "trajectory.json"), "utf8");
  const trajectory = JSON.parse(trajectoryText) as AtifTrajectory;
  const stderr = await readFile(join(value.paths.execution, "stderr.log"), "utf8");
  return { session, trajectory, stderr };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("treats exit 0 as success, synthesizes the trajectory, and maps the usage file", async () => {
  const value = await context("success");
  const usagePath = await writeUsage(value.paths.execution, { input_tokens: 12, output_tokens: 5, total_tokens: 17, cache_read_tokens: 2, cache_write_tokens: 1 });
  const process = processHandle({ stdout: "Answer: 42", stderr: "model cache hit" });

  const result = await consumeHermes(process.handle, value, "", usagePath);

  expect(result).toEqual({ finalText: "Answer: 42", usage: {
    inputTokens: 12, outputTokens: 5, totalTokens: 17, cacheReadTokens: 2, cacheWriteTokens: 1,
  } });
  const saved = await evidence(value);
  expect(saved.trajectory.final_metrics).toMatchObject({ total_prompt_tokens: 12, total_completion_tokens: 5 });
  expect(saved.trajectory.extra.complete).toBe(true);
  expect(JSON.parse(saved.session)).toMatchObject({ exitCode: 0, nativeUsage: { cache_read_tokens: 2, cache_write_tokens: 1 } });
  expect(saved.trajectory.extra.native_events).toEqual([JSON.parse(saved.session)]);
  expect(saved.stderr).toBe("model cache hit");
  expect(process.stopped()).toBe(0);
});

test("gates on a nonzero exit code and never reads stdout as the answer (H4)", async () => {
  const value = await context("failed");
  const usagePath = await writeUsage(value.paths.execution, { completed: false });
  const process = processHandle({ stdout: "hermes exploded here", stderr: "traceback", code: 2 });

  await expect(consumeHermes(process.handle, value, "", usagePath)).rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
  const saved = await evidence(value);
  expect(saved.trajectory.extra.complete).toBe(false);
  expect(saved.trajectory.steps.some(step => step.extra?.type === "error")).toBe(true);
  expect(saved.session).not.toContain("hermes exploded");
});

test.each([{ code: 1, signal: null }, { code: 137, signal: null }, { code: 2, signal: "SIGTERM" }])(
  "rejects abnormal exit $code/$signal even with captured length evidence", async exit => {
    const value = await context("truncated-exit");
    const report = await writeUsage(value.paths.execution, { evaluator_output: { finishReason: "length", finalText: "partial" } });
    await expect(consumeHermes(processHandle({ ...exit, stdout: "partial" }).handle, value, "", report))
      .rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
  },
);

test("rejects an empty answer (exit 1) instead of returning a blank result", async () => {
  const value = await context("empty");
  const usagePath = await writeUsage(value.paths.execution, { completed: false });
  const process = processHandle({ stdout: "", stderr: "no answer", code: 1 });

  await expect(consumeHermes(process.handle, value, "", usagePath)).rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
  const saved = await evidence(value);
  expect(saved.trajectory.extra.complete).toBe(false);
});

test("keeps usage unknown when the usage file is missing", async () => {
  const value = await context("unknown-usage");
  const process = processHandle({ stdout: "done" });

  const result = await consumeHermes(process.handle, value, "", join(value.paths.execution, "usage.json"));
  expect(result).toEqual({ finalText: "done", usage: { inputTokens: null, outputTokens: null, totalTokens: null } });
  expect((await evidence(value)).trajectory.extra.complete).toBe(true);
});

test("rejects an interrupted exit (SIGINT, code 130)", async () => {
  const value = await context("interrupt");
  const usagePath = await writeUsage(value.paths.execution, { completed: false });
  const process = processHandle({ stdout: "", stderr: "interrupted", code: 130 });
  await expect(consumeHermes(process.handle, value, "", usagePath)).rejects.toMatchObject({ code: "SOLVER_PROCESS_CRASHED" });
});

test("redacts the credential from stdout, stderr, and the synthesized evidence", async () => {
  const value = await context("redact");
  const secret = "hermes/secret+canary";
  const encoded = encodeURIComponent(secret);
  const usagePath = await writeUsage(value.paths.execution, { input_tokens: 1, output_tokens: 1, total_tokens: 2 });
  const process = processHandle({ stdout: `final ${secret}`, stderr: `stderr ${secret} ${encoded}` });

  const result = await consumeHermes(process.handle, value, secret, usagePath);
  expect(result.finalText).not.toContain(secret);
  const saved = await evidence(value);
  expect(saved.session + JSON.stringify(saved.trajectory) + saved.stderr).not.toContain(secret);
  expect(saved.stderr).toBe("stderr [redacted] [redacted]");
});

test("stops the process and retains partial evidence when cancelled", async () => {
  const controller = new AbortController();
  const value = await context("cancel", controller.signal);
  const usagePath = await writeUsage(value.paths.execution, { completed: false });
  const release = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  let stopped = 0;
  const stdout = (async function* () {
    yield Buffer.from("partial answer", "utf8");
    await release.promise;
  })();
  const handle: ProcessHandle = {
    stdout,
    stderr: bytes("partial stderr"),
    done: exited.promise,
    async stop() {
      stopped++;
      release.resolve();
      exited.resolve({ code: null, signal: "SIGTERM" });
    },
  };

  const consuming = consumeHermes(handle, value, "", usagePath);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(new DOMException("cancelled", "AbortError"));

  await expect(consuming).rejects.toMatchObject({ name: "AbortError" });
  expect(stopped).toBe(1);
  const saved = await evidence(value);
  expect(saved.trajectory.extra.complete).toBe(false);
});

test("Hermes native fallback retains cached input, model attribution and confirmed auxiliary counts once", async () => {
  const value = await context("auxiliary");
  const main = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 30, reasoningTokens: 7 };
  const file = await writeUsage(value.paths.execution, { model: "test", input_tokens: 100, output_tokens: 10,
    cache_read_tokens: 30, cache_write_tokens: 0, reasoning_tokens: 7, api_calls: 1,
    auxiliary: { input_tokens: 20, output_tokens: 3, cache_read_tokens: 10, reasoning_tokens: 2, api_calls: 1 },
    total_including_auxiliary: { total_tokens: 133, api_calls: 2 } });
  const stderr = 'EVALUATOR_MODEL_USAGE {"requests":0,"reported":0,"usage":{}}\n';
  const result = await consumeHermes(processHandle({ stdout: "done", stderr }).handle, value, "", file);
  expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 13, totalTokens: 133, cacheReadTokens: 40,
    reasoningTokens: 9, modelUsage: { test: main } });
  expect(result.observations).toMatchObject({ tokenAccounting: { source: "native", complete: false } });
});

test("Hermes relay covers a delegated model request outside the parent usage file", async () => {
  const value = await context("delegate");
  const file = await writeUsage(value.paths.execution, { model: "test", api_calls: 2,
    input_tokens: 400, output_tokens: 40, total_tokens: 440, cache_read_tokens: 120 });
  const counts = { inputTokens: 600, outputTokens: 60, totalTokens: 660, cacheReadTokens: 180, reasoningTokens: 24 };
  const usage = { ...counts, modelUsage: { test: counts } };
  const stderr = "EVALUATOR_MODEL_USAGE " + JSON.stringify({ requests: 3, reported: 3, usage }) + "\n";
  const result = await consumeHermes(processHandle({ stdout: "done", stderr }).handle, value, "", file);
  expect(result.usage).toEqual(usage);
  expect(result.observations).toMatchObject({ tokenAccounting: { requests: 3, reported: 3, complete: true } });
  expect((await evidence(value)).trajectory.final_metrics).toMatchObject({ total_prompt_tokens: 600,
    total_completion_tokens: 60, total_cached_tokens: 180 });
});
