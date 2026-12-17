// Run in separate processes to measure peak RSS independently for each size.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { ResourceScope } from "../dist/core/resources/scope.js";
import { planLayout } from "../dist/core/results/layout.js";
import { resultIndex } from "../dist/core/results/result-index.js";
import { selectAttemptRecords } from "../dist/core/results/unit-result-resolver.js";

const size = Number(process.argv[2] ?? 10000);
assert.ok(Number.isSafeInteger(size) && size > 0);
const path = ".scratch/results-" + size + ".jsonl";
await mkdir(".scratch", { recursive: true });
// Exercise short-lived stage scopes independently from index generation.
const stageStart = performance.now();
const signal = new AbortController().signal;
const context = () => ({ signal, remainingMs: () => Infinity, reason: "completed" });
let live = 0;
for (let i = 0; i < size; i++) {
  const stage = new ResourceScope("stage", signal, context, event => assert.equal(event.status, "completed"));
  await stage.acquire({ key: "session", ownership: "owned", create: async () => ++live,
    cleanup: { release: async () => { live--; } } });
  await stage.close();
  assert.equal(live, 0);
}
const stageMs = Math.round(performance.now() - stageStart);
const start = performance.now();
const refs = Array.from({ length: size }, (_, i) => ({ id: "case-" + i, recordKey: i }));
const run = { runId: "scale", protocol: { root: "cases", resultSchema: "scale", resultVersion: 1 },
  units: planLayout({ evidenceName: unit => unit.id }, refs) };
const attempts = [];
const stamp = "2026-12-17T00:00:00.000Z";
for (const [i, { id: unitId }] of refs.entries()) {
  const key = { runId: "scale", unitId, attemptId: "final" };
  if (i % 4 === 0) attempts.push({ key: { ...key, attemptId: "lost" }, ordinal: 1, record: null });
  attempts.push({ key, ordinal: 2, record: {
    schemaVersion: 4, key, executionStatus: "completed", cleanupStatus: "cleaned",
    assessment: { status: "valid", passed: i % 2 === 0 },
    result: { schema: "scale", version: 1, payload: null },
    errors: [], environments: {}, collection: { status: "not-produced", groups: {} },
    startedAt: stamp, finishedAt: stamp, durationMs: 0, phaseDurationMs: {},
  } });
}
const records = selectAttemptRecords(run, attempts);
const selectedMs = Math.round(performance.now() - start);
assert.equal(records.length, size);
assert.equal(records.filter(r => r.assessment.passed).length, Math.ceil(size / 2));
function* lines() {
  for (const row of resultIndex({ run, records, attemptHistory: attempts })) yield JSON.stringify(row) + "\n";
}
await pipeline(lines(), createWriteStream(path));
const publishedMs = Math.round(performance.now() - start);
let count = 0;
for await (const line of createInterface({ input: createReadStream(path) })) {
  const row = JSON.parse(line);
  assert.equal(row.unitId, refs[count].id);
  assert.equal(row.attemptId, "final");
  assert.equal(row.attemptCount, count % 4 === 0 ? 2 : 1);
  count++;
}
assert.equal(count, size);
console.log({ size, stageMs, selectedMs, publishedMs, readMs: Math.round(performance.now() - start) - publishedMs,
  peakKiB: process.resourceUsage().maxRSS, bytes: (await stat(path)).size });
