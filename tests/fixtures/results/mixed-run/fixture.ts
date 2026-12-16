import { harnessResult } from "../../../../src/domains/harness/result.js";
import type { ResultSnapshot } from "../../../../src/index.js";
import { storeRecord, fixtureFailure, harnessIdentity } from "../store-fixture.js";

const first = storeRecord({ runId: "mixed", taskId: "pass", attemptId: "a1" });
first.durationMs = 100; first.phaseDurationMs = { solve: 80, verify: 10 };
harnessResult(first)!.solve!.usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
const second = storeRecord({ runId: "mixed", taskId: "wrong", attemptId: "a2" });
second.durationMs = 40; second.phaseDurationMs = { solve: 30, verify: 5 };
second.assessment = { status: "valid", score: 0, passed: false };
harnessResult(second)!.verdict = { score: 0, passed: false, details: {} };
harnessResult(second)!.solve!.usage = { inputTokens: null, outputTokens: 3, totalTokens: null };
for (const record of [first, second]) {
  record.accounting = { usage: harnessResult(record)!.solve!.usage, cost: null, currency: null, complete: true };
}
const third = storeRecord({ runId: "mixed", taskId: "error", attemptId: "a3" });
third.durationMs = 20; third.phaseDurationMs = { environment: 20 };
third.executionStatus = "failed"; third.assessment = { status: "unavailable", reason: "fixture failure" }; delete third.result;
third.errors = [fixtureFailure("environment", "ENV_PREPARATION_FAILED", "fixture failure")];

export const mixedSnapshot: ResultSnapshot = {
  run: {
    schemaVersion: 2, preparationKind: "on-demand", protocol: harnessIdentity, runId: "mixed", source: { source: "fixture", revision: "locked", files: [], metadata: {} },
    taskIds: ["pass", "wrong", "error", "pending"], configFingerprint: "config-fingerprint", pluginVersions: { fixture: "1" },
    startedAt: "2026-09-18T00:00:00Z", finishedAt: "2026-09-18T00:00:00.100Z", durationMs: 100, status: "cancelled",
  },
  records: [first, second, third], pendingTaskIds: ["pending"], digest: "snapshot-digest",
};
