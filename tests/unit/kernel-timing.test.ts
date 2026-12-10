import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { kernelVerdict } from "../../src/plugins/benchmarks/operator/kernel/result.js";
import { expect, test } from "vitest";
import { parseKernelTimingEvidence, auditKernelTimingSample } from "../../src/plugins/benchmarks/operator/kernel/timing.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/kernel-timing-flow.json", import.meta.url), "utf8")) as { csv: string; trace: string; traceHostDirect: string; traceHostQueued: string };
const hash = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
const sample = {csvPath: "profile-reference/kernel_details.csv", csvSha256: hash(fixture.csv),
  tracePath: "profile-reference/trace_view.json", traceSha256: hash(fixture.trace),
  warmup: 1, repeat: 2, meanMs: 0.03, rows: [
    {step:0,device:"0",stream:"61",name:"warmup",startUs:1793620535000000,durationUs:900},
    {step:1,device:"0",stream:"61",name:"copy",startUs:1793620535001000,durationUs:10},
    {step:1,device:"0",stream:"61",name:"transpose",startUs:1793620535001010,durationUs:30},
    {step:2,device:"0",stream:"61",name:"copy",startUs:1793620535001050,durationUs:20}]};
const evidence = () => parseKernelTimingEvidence({schemaVersion:2,method:"profiler-flow/v1",reference:sample,
  candidate:{...sample,csvPath:"profile-candidate/kernel_details.csv",tracePath:"profile-candidate/trace_view.json"}});

test("flow evidence audits original CSV and trace with exact large IDs despite wrong CSV steps", () => {
  const parsed = evidence();
  expect(parsed.reference.meanMs).toBe(0.03);
  expect(() => auditKernelTimingSample(parsed.reference, fixture.csv, fixture.trace)).not.toThrow();
  expect(() => auditKernelTimingSample(parsed.reference, fixture.csv.replace(",20\n", ",30\n"), fixture.trace)).toThrow();
  expect(() => auditKernelTimingSample(parsed.reference, fixture.csv, fixture.trace + " ")).toThrow();
});

test("flow audit rejects missing associations and ambiguous framework steps even with matching hashes", () => {
  for (const trace of [fixture.trace.replace('"ph":"f"','"ph":"i"'), fixture.trace.replace('ProfilerStep#2','ProfilerStep#1')]) {
    expect(() => auditKernelTimingSample({...sample,traceSha256:hash(trace)},fixture.csv,trace)).toThrow();
  }
  expect(() => auditKernelTimingSample({...sample,rows:sample.rows.map((r,i)=>i===3?{...r,step:1}:r)},fixture.csv,fixture.trace)).toThrow();
});

test("timing evidence rejects mismatched means, missing steps and mixed devices", () => {
  const valid=evidence();
  for (const reference of [{...sample,meanMs:1},{...sample,rows:sample.rows.slice(1)},
    {...sample,rows:sample.rows.map((r,i)=>i===3?{...r,device:'1'}:r)}]) {
    expect(() => parseKernelTimingEvidence({...valid,reference})).toThrow();
  }
  expect(() => parseKernelTimingEvidence({...valid,candidate:sample})).toThrow();
});

test("Python flow collector rejects incomplete associations without NPU", () => {
  execFileSync("python3", [fileURLToPath(new URL("./test_kernel_timing.py",import.meta.url))], {timeout:5000});
});

test("flow audit supports direct and asynchronous host launch associations", () => {
  for (const trace of [fixture.traceHostDirect, fixture.traceHostQueued]) {
    expect(() => auditKernelTimingSample({...sample,traceSha256:hash(trace)},fixture.csv,trace)).not.toThrow();
  }
});

test("flow audit rejects missing IDs and mixed trace device processes", () => {
  for (const trace of [fixture.trace.replaceAll('"id":1793620535878030300,',''),
    fixture.trace.replace('"pid":20','"pid":21').replace('"pid":20','"pid":21')]) {
    expect(() => auditKernelTimingSample({...sample,traceSha256:hash(trace)},fixture.csv,trace)).toThrow();
  }
});

test("flow audit rejects an unrepresented device target even without task type metadata", () => {
  const csv = fixture.csv.split('\n').filter(line => !line.includes(',transpose,')).join('\n');
  const trace = fixture.trace.replace('"Task Id":42,"Task Type":"AI_VECTOR_CORE"','"Task Id":42');
  const partial = {...sample,csvSha256:hash(csv),traceSha256:hash(trace),meanMs:0.015,rows:sample.rows.filter(r=>r.name!=='transpose')};
  expect(() => auditKernelTimingSample(partial,csv,trace)).toThrow();
});

test("audits preparation steps only for mutable contracts and includes every execution kernel", () => {
  const prepared = JSON.parse(readFileSync(new URL("../fixtures/kernel-timing-prepared.json", import.meta.url), "utf8"));
  const trace = JSON.stringify(prepared.trace);
  const row = { device: "0", stream: "7", name: "work" };
  const entry = { ...sample, stepLayout: "prepare-then-run" as const, repeat: 1, meanMs: 0.004,
    csvSha256: hash(prepared.csv), traceSha256: hash(trace),
    rows: [{ step: 0, ...row, startUs: 110, durationUs: 10 }, { step: 1, ...row, startUs: 310, durationUs: 4 }] };
  const mutable = { inputUnmodified: false };
  expect(() => auditKernelTimingSample(entry, prepared.csv, trace, mutable)).not.toThrow();
  expect(() => auditKernelTimingSample(entry, prepared.csv, trace)).toThrow();
  expect(() => auditKernelTimingSample(entry, prepared.csv, trace, { inputUnmodified: true })).toThrow();
  const omitted = prepared.csv.replace("0,7,work,210,70\n", "");
  expect(() => auditKernelTimingSample({ ...entry, csvSha256: hash(omitted) }, omitted, trace, mutable)).toThrow();
  expect(() => auditKernelTimingSample(sample, fixture.csv, fixture.trace, mutable)).toThrow(/prepare-then-run/);
  expect(() => parseKernelTimingEvidence(evidence(), mutable)).toThrow(/prepare-then-run/);
});

test("Ascend C ranks all measured candidate kernels by cumulative duration and keeps the raw evidence", () => {
  const timing = evidence();
  timing.reference.rows.forEach(row => { row.name = "reference-only"; });
  const last = timing.candidate.rows.at(-1)!;
  last.durationUs = 30;
  timing.candidate.meanMs = 0.035;
  const verdict = kernelVerdict({ operation: "evaluate", status: "passed", error: "", candidateSha256: "a".repeat(64),
    referenceKind: "pytorch", timingScope: "all-device-kernels", candidateMs: 0.035, referenceMs: 0.03, speedup: 0.03 / 0.035,
    timingEvidence: timing }, "a".repeat(64), "pytorch", [], false, undefined, "evaluate", { caseId: "demo", seed: 4, candidateTreeSha256: "b".repeat(64) });
  expect(verdict.details).toMatchObject({ timingEvidence: timing, hotspots: { caseId: "demo", seed: 4,
    candidateSha256: "a".repeat(64), candidateTreeSha256: "b".repeat(64), kernels: [
      { name: "copy", launchCount: 2, durationUs: 40, share: 40 / 70 },
      { name: "transpose", launchCount: 1, durationUs: 30, share: 30 / 70 },
    ] } });
});

test("matches 910B4 sub-nanosecond trace durations only with the same task identity", () => {
  const csv = fixture.csv.replace(",30\n", ",30.000\n");
  const check = (duration: number, task = 42) => {
    const trace = fixture.trace.replace('"dur":30,"args":{"Task Id":42', `"dur":${duration},"args":{"Task Id":${task}`);
    return () => auditKernelTimingSample({ ...sample, csvSha256: hash(csv), traceSha256: hash(trace) }, csv, trace);
  };
  expect(check(30.00075)).not.toThrow();
  expect(check(29.99975)).not.toThrow();
  expect(check(30.001)).toThrow();
  expect(check(30.00075, 43)).toThrow();
});
