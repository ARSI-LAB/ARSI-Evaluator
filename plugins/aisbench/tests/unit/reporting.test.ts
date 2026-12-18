import { renderReportSection } from "arsi-evaluator";
import { inferenceResult } from "arsi-evaluator";
import { expect, test } from "vitest";
import type { ResultSnapshot } from "arsi-evaluator";
import { AisbenchPerformanceMetrics, aisbenchReport } from "../../native-results.js";
import { aisbenchMeasurementFiles } from "../../measurement-files.js";
import { aisbenchRecord, aisbenchSnapshot, aisbenchSummary } from "../fixtures/results.js";

const compute = (snapshot: ResultSnapshot) => new AisbenchPerformanceMetrics().calculate(snapshot);
const recordOf = (snapshot: ResultSnapshot) => snapshot.records[0]!;
async function render(snapshot: ResultSnapshot) {
  return (await aisbenchReport.sections({ snapshot, evidenceRoot: "", metrics: {} })).flatMap(section => renderReportSection(section)).join("\n");
}

test("saved groups retain raw rows, prefix conditions and units without producing a whole report", async () => {
  const snapshot = aisbenchSnapshot();
  const result = await compute(snapshot);
  expect(result.points[0]).toMatchObject({ status: "measured", groups: [{ statistics: aisbenchSummary().rows }] });
  expect(JSON.stringify(result)).not.toMatch(/"score"|"passed"/u);
  const text = await render(snapshot);
  for (const field of ["prefixRatio", "3.4", "8.1", "160"]) expect(text).toContain(field);
  expect(text).not.toMatch(/^# /mu);
  snapshot.run.requestedMetrics = ["service/requests"];
  const point = result.points[0]!;
  const rows = [{ qps: "3.1" }, { qps: "4.2", "TTFT P90": "3.80", E2E_throughput: "5" }];
  const groups = [...point.groups, { workload: {}, statistics: rows, status: "measured" }];
  const [file] = aisbenchMeasurementFiles(snapshot, { ...result, points: [{ ...point, groups }] });
  const published = JSON.parse(JSON.stringify(file!.points[0]));
  expect(published.performance.values.groups[0].metrics).toMatchObject({
    requestThroughput: { value: 3.4, unit: "requests/sec" }, tpotP90: { value: null, unit: "ms" },
  });
  const values = [];
  for (const group of published.performance.values.groups) {
    for (const metric of Object.values<{ source: string | null; value: number | null }>(group.metrics)) {
      if (metric.source === null) { expect(metric.value).toBeNull(); continue; }
      const original = metric.source.slice(1).split("/").reduce((row, key) =>
        row[key.replaceAll("~1", "/").replaceAll("~0", "~")], published);
      expect(Number(original)).toBe(metric.value);
      values.push(original);
    }
  }
  expect(values).toEqual(["3.4", "4.2", "5", "3.80"]);
});

test.each(["failed", "cancelled", "incomplete", "pending"] as const)("%s attempts cannot publish stale measurements", async state => {
  const snapshot = aisbenchSnapshot();
  const record = recordOf(snapshot);
  if (state === "pending") { snapshot.records = []; snapshot.pendingUnitIds = [record.key.unitId]; }
  else if (state === "incomplete") record.collection.status = record.collection.groups.performance!.status = "partial";
  else record.executionStatus = state;
  expect((await compute(snapshot)).points[0]).toMatchObject({ groups: [] });
  expect(await render(snapshot)).not.toContain("3.4");
});

test.each(["measurement", "verdict", "observations"] as const)("missing %s is incomplete", async missing => {
  const snapshot = aisbenchSnapshot();
  const result = inferenceResult(recordOf(snapshot))!;
  if (missing === "observations") result.measurement!.observations = null;
  else result[missing] = null;
  result.verdict = null;
  recordOf(snapshot).assessment = { status: "unavailable", reason: "missing" };
  expect((await compute(snapshot)).points[0]).toMatchObject({ status: "incomplete", groups: [] });
});

test.each(["bundleDigest", "unitId", "schemaVersion", "kind", "groups"])("reject corrupt observation %s", async field => {
  const snapshot = aisbenchSnapshot();
  const raw = inferenceResult(recordOf(snapshot))!.measurement!.observations;
  if (!raw || typeof raw !== "object") throw new Error("Missing fixture");
  Reflect.set(raw, field, "forged");
  await expect(compute(snapshot)).rejects.toThrow();
});

test("component content escapes workload and dataset fields", async () => {
  const snapshot = aisbenchSnapshot();
  const raw = inferenceResult(recordOf(snapshot))!.measurement!.observations;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.groups)) throw new Error("Missing groups");
  raw.groups.push({ model: "<script>", dataset: "x|y", totals: {}, status: "partial" });
  const text = await render(snapshot);
  expect(text).not.toContain("<script>");
  expect(text).toContain("&lt;script&gt;");
});

test.each([
  ["foreign run", (s: ResultSnapshot) => { recordOf(s).key.runId = "different"; }],
  ["foreign task", (s: ResultSnapshot) => { recordOf(s).key.unitId = "different"; }],
  ["duplicate record", (s: ResultSnapshot) => { s.records.push(aisbenchRecord()); }],
  ["duplicate task", (s: ResultSnapshot) => { s.run.units.push(...s.run.units); }],
  ["wrong kind", (s: ResultSnapshot) => { recordOf(s).result!.schema = "harness.result"; }],
  ["foreign pending task", (s: ResultSnapshot) => { s.pendingUnitIds = ["different"]; }],
  ["duplicate pending task", (s: ResultSnapshot) => { s.pendingUnitIds = [...s.run.units.map(unit => unit.id), ...s.run.units.map(unit => unit.id)]; }],
] as const)("rejects %s rather than changing the selected task set", async (_name, corrupt) => {
  const snapshot = aisbenchSnapshot();
  corrupt(snapshot);
  await expect(compute(snapshot)).rejects.toThrow(/run|task|kind|pending|duplicate/iu);
});

test("uses the host-selected record even when an older attempt exists in history", async () => {
  const snapshot = aisbenchSnapshot();
  const previous = aisbenchRecord();
  previous.key.attemptId = "old-attempt";
  previous.executionStatus = "failed";
  snapshot.attemptHistory = [{ key: previous.key, ordinal: 1, allocatedAt: previous.startedAt, record: previous }];
  expect(await compute(snapshot)).toMatchObject({ points: [{ status: "measured" }] });
});

test("rejects runtime provenance mismatches before emitting normalized metrics", async () => {
  const snapshot = aisbenchSnapshot();
  snapshot.run.runtimeProvenance = { bundleDigest: "b".repeat(64), aisbenchVersion: "1.0.0" };
  await expect(compute(snapshot)).rejects.toThrow(/runtime provenance/);
});

test("skipping profiling preserves partial requests and measured engine data on rebuild", async () => {
  const snapshot = aisbenchSnapshot();
  snapshot.run.requestedMetrics = ["service/requests", "engine/engine"];
  const record = recordOf(snapshot);
  const payload = inferenceResult(record)!;
  const obs = payload.measurement!.observations;
  if (!obs || typeof obs !== "object" || Array.isArray(obs) || !Array.isArray(obs.groups)) throw new Error("missing groups");
  Object.assign(obs.groups[0]!, { status: "partial" });
  obs.collections = [{ dataset: "gsm8k", engine: { status: "measured", series: [{ value: 123 }] } }];
  payload.steps = [{ name: "performance", evidencePath: "performance", startedAt: record.startedAt,
    finishedAt: record.finishedAt, measurement: payload.measurement, verdict: payload.verdict, errors: [] }];
  payload.verdict = null;
  record.executionStatus = "failed";
  record.assessment = { status: "invalid", reason: "VERIFY_RESULT_INVALID" };
  const result = await compute(snapshot);
  expect(result.points[0]).toMatchObject({ status: "partial", groups: [{ status: "partial" }],
    collections: [{ engine: { status: "measured" } }, { profiling: { status: "skipped" } }] });
  const series = aisbenchMeasurementFiles(snapshot, result);
  expect(series.flatMap(file => Object.values(file.status))).toEqual(["partial", "measured"]);
  const rebuilt = JSON.parse(JSON.stringify(snapshot));
  expect(aisbenchMeasurementFiles(rebuilt, await compute(rebuilt))).toEqual(series);
  expect(await render(rebuilt)).toContain("3.4");
});
