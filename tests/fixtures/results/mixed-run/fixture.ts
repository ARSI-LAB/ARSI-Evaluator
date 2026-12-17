import { tokenMeters } from "../../../../src/core/results/meters.js";
import { createHash } from "node:crypto";
import { harnessResult } from "../../../../src/domains/harness/result.js";
import type { ResultSnapshot } from "../../../../src/index.js";
import { storeRecord, fixtureFailure, harnessIdentity } from "../store-fixture.js";

const first = storeRecord({ runId: "mixed", unitId: "pass", attemptId: "a1" });
first.durationMs = 100; first.phaseDurationMs = { execute: 90 }; first.stageDurationMs = { solve: 80, verify: 10 };
harnessResult(first)!.solve!.usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
const second = storeRecord({ runId: "mixed", unitId: "wrong", attemptId: "a2" });
second.durationMs = 40; second.phaseDurationMs = { execute: 35 }; second.stageDurationMs = { solve: 30, verify: 5 };
second.assessment = { status: "valid", score: 0, passed: false };
harnessResult(second)!.verdict = { score: 0, passed: false, details: {} };
harnessResult(second)!.solve!.usage = { inputTokens: null, outputTokens: 3, totalTokens: null };
for (const record of [first, second]) {
  record.accounting = tokenMeters({ usage: harnessResult(record)!.solve!.usage, cost: null, currency: null, complete: true });
}
const third = storeRecord({ runId: "mixed", unitId: "error", attemptId: "a3" });
third.durationMs = 20; third.stageDurationMs = {}; third.phaseDurationMs = { environment: 20 };
third.executionStatus = "failed"; third.assessment = { status: "unavailable", reason: "fixture failure" }; delete third.result;
third.errors = [fixtureFailure("environment", "ENV_PREPARATION_FAILED", "fixture failure")];

export const mixedSnapshot: ResultSnapshot = {
  run: {
    schemaVersion: 4, preparationKind: "on-demand", protocol: harnessIdentity, runId: "mixed", source: { source: "fixture", revision: "locked", files: [], metadata: {} },
    units: ["pass", "wrong", "error", "pending"].map(id => ({ id, directory: createHash("sha256").update(id).digest("hex"), dimensions: null })), configFingerprint: "config-fingerprint", pluginVersions: { fixture: "1" },
    startedAt: "2026-09-18T00:00:00Z", finishedAt: "2026-09-18T00:00:00.100Z", durationMs: 100, status: "cancelled",
  },
  records: [first, second, third], pendingUnitIds: ["pending"], digest: "snapshot-digest",
};
