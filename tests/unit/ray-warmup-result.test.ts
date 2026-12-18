import { expect, test } from "vitest";
import { parseWarmupSummary } from "../../src/application/ray/warmup-result.js";
import { classifyError } from "../../src/core/errors/classify.js";

const summary = { status: "ready", unitIds: ["a"], readyUnitIds: ["a"], failures: [], preparationRounds: [],
  placements: [{ unitId: "a", nodeId: "node" }], durationMs: 1 };

test("remote warmup summary keeps placement and task outcomes", () => {
  expect(parseWarmupSummary(summary)).toEqual(summary);
  const failed = { ...summary, status: "error", readyUnitIds: [],
    failures: [{ unitId: "a", failure: classifyError(new Error("failed"), { phase: "prepare" }) }] };
  expect(parseWarmupSummary(failed)).toEqual(failed);
});

test.each([
  { ...summary, readyUnitIds: [] }, { ...summary, unitIds: ["a", "a"] }, { ...summary, status: "error" },
  { ...summary, placements: [{ unitId: "other", nodeId: "node" }] },
  { ...summary, placements: [...summary.placements, ...summary.placements] },
  { ...summary, durationMs: -1 }, { ...summary, preparationRounds: [{}] },
  { ...summary, failures: [{ unitId: "a", failure: { message: "malformed" } }] },
])("malformed warmup summary is not reported as success", value => {
  expect(() => parseWarmupSummary(value)).toThrow();
});
