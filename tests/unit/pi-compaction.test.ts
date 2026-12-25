import { expect, test, vi } from "vitest";
import { PiObservations } from "../../src/runtimes/pi/runtime-observations.js";
import { projectRunnerInput } from "../../src/runtimes/pi/protocol.js";
import type { RuntimeObservation } from "../../src/domains/harness/contracts/observations.js";
import { runtimeEvent } from "../../src/domains/harness/evidence/validation.js";

const input = projectRunnerInput({
  key: { runId: "r", attemptId: "a", unitId: "u" }, input: { id: "u", prompt: "Question" },
  auth: { value: "fixture", reference: null }, workdir: "/work", outputDir: "/example",
  model: { name: "example", endpoint: null, provider: null, api: "openai-completions" },
});

function usage(input: number, output: number) {
  return { input, output, totalTokens: input + output + 80, cacheRead: 70, cacheWrite: 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

test("native summary calls share one activity, preserve usage, and do not consume a normal assistant turn", () => {
  const events: RuntimeObservation[] = [];
  const observer = new PiObservations(input, e => events.push(e));
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  try {
    expect(observer.summaryCall()).toBe(false);
    observer.accept({ type: "compaction_start", reason: "threshold" });
    expect(observer.summaryCall()).toBe(true);
    expect(observer.summaryCall()).toBe(true);
    clock.mockReturnValue(19705);
    observer.accept({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false,
      result: { summary: "PRIVATE", firstKeptEntryId: "PRIVATE", tokensBefore: 128735,
        estimatedTokensAfter: 21000, usage: usage(44329, 1405) } });
    expect(observer.summaryCall()).toBe(false);
    observer.accept({ type: "message_end", message: { role: "assistant", content: [], model: "example",
      provider: "example", api: "openai-completions", stopReason: "stop", timestamp: 1, usage: usage(23528, 10) } });
    observer.finish();
    expect(events).toMatchObject([
      { fact: "compaction", turn: 0, compaction: { calls: 2, trigger: "threshold", status: "completed", durationMs: 19605,
        tokensBefore: 128735, estimatedTokensAfter: 21000,
        usage: { source: "session", inputTokens: 44409, outputTokens: 1405, cachedTokens: 70, cacheWriteTokens: 10 } } },
      { fact: "stop", turn: 1, inputAfterCompaction: 23608 },
    ]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
    expect(events.every(runtimeEvent)).toBe(true);
  } finally { clock.mockRestore(); }
});

test("a stopped or abandoned compaction has an explicit status and no invented counts", () => {
  const events: RuntimeObservation[] = [];
  const observer = new PiObservations(input, e => events.push(e));
  observer.accept({ type: "compaction_start", reason: "manual" });
  observer.accept({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false });
  observer.accept({ type: "compaction_start", reason: "overflow" });
  observer.summaryCall();
  observer.finish();
  expect(events).toMatchObject([{ compaction: { status: "cancelled" } }, { compaction: { status: "interrupted", calls: 1 } }]);
  expect(events.every(runtimeEvent)).toBe(true);
  expect(JSON.stringify(events)).not.toContain("usage");
  expect(runtimeEvent({ ...events[0], compaction: { status: "error", trigger: "manual", tokensBefore: -1 } })).toBe(false);
});
