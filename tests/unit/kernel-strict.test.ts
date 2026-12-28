import { expect, test } from "vitest";
import { parseKernelContract, parseKernelAssessment, KERNEL_TENSOR_DTYPES } from "../../src/domains/operator/benchmarks/kernel/strict.js";
import { parseKernelManifest } from "../../src/domains/operator/benchmarks/kernel/index.js";

const contract = { caseId: "fixed", inputs: [{ shape: [2, 4], dtype: "float16", contiguous: true }],
  output: { shape: [2, 2, 2], dtype: "float16", contiguous: true, independent: true }, inputUnmodified: true };
test("kernel manifest accepts and validates an explicit strict contract", () => {
  const task = { id: "t", problem: "p.py", candidate: "candidate/c.py", candidateRoot: "candidate", referenceKind: "pytorch", contract };
  expect(parseKernelManifest({ tasks: [task] })[0]?.contract).toEqual(contract);
  expect(() => parseKernelContract({ ...contract, output: { ...contract.output, shape: [0] } })).toThrow(/shape/);
  expect(() => parseKernelContract({ ...contract, unknown: true })).toThrow(/unknown/i);
});
test("strict manifests retain mixed floating dtypes, scalars and optional contiguity", () => {
  const mixed = { ...contract, inputs: [
    { shape: [], dtype: "float32", contiguous: true },
    { shape: [2, 3], dtype: "bfloat16", contiguous: false },
  ], output: { shape: [], dtype: "bfloat16", contiguous: true, independent: true } };
  const task = { id: "t", problem: "p.py", candidate: "candidate/c.py", candidateRoot: "candidate", referenceKind: "pytorch", contract: mixed };
  expect(parseKernelManifest({ tasks: [task] })[0]?.contract).toEqual(mixed);
  for (const change of [{ dtype: "float64" }, { dtype: "uint8" }, { contiguous: 0 }, { shape: [2, 0] }])
    expect(() => parseKernelContract({ ...mixed, inputs: [{ ...mixed.inputs[0], ...change }] })).toThrow();
  expect(() => parseKernelContract({ ...mixed, output: { ...mixed.output, dtype: "float64" } })).toThrow();
});
test("strict assessment rejects missing checks and unknown check states", () => {
  expect(() => parseKernelAssessment({ checks: [] }, parseKernelContract(contract), [42])).toThrow();
});

test("strict contracts validate each ordered output and bind its position to the assessment", () => {
  const quantized = { ...contract.output, dtype: "int8" };
  const scale = { ...contract.output, shape: [], dtype: "float32" };
  const value = { ...contract, output: [quantized, scale] };
  const parsed = parseKernelContract(value);
  expect(parsed).toEqual(value);
  expect(kernelContractDigest(parsed)).not.toBe(kernelContractDigest(parseKernelContract({ ...value, output: [scale, quantized] })));
  for (const output of [[], [scale, { ...quantized, dtype: "uint8" }], [scale, { ...quantized, independent: 1 }]])
    expect(() => parseKernelContract({ ...value, output })).toThrow();
});

test("matching non-finite values is an explicit, digest-bound contract option", () => {
  const value = { ...contract, nonFinite: "match-reference" };
  expect(parseKernelContract(value)).toEqual(value);
  expect(kernelContractDigest(parseKernelContract(value))).not.toBe(kernelContractDigest(parseKernelContract(contract)));
  expect(() => parseKernelContract({ ...contract, nonFinite: true })).toThrow(/nonFinite/);
});

import { kernelContractDigest, KERNEL_CHECK_IDS } from "../../src/domains/operator/benchmarks/kernel/strict.js";
import { kernelVerdict } from "../../src/domains/operator/benchmarks/kernel/result.js";
const parsed = parseKernelContract(contract);
const assessment = () => ({ contractSha256: kernelContractDigest(parsed),
  checks: [0, 1].flatMap(call => KERNEL_CHECK_IDS.map(id => ({ id, seed: 42, call, status: "passed", message: "" }))),
  effectiveProtocol: { seeds: [42], rtol: 0, atol: 0, warmup: 5, repeat: 20, timingScope: "all-device-kernels", aggregation: "iteration-mean", timingSeed: 42 },
  environment: { python: "fixture", torch: "fixture", torchNpu: "fixture", triton: "fixture", cann: "fixture", driver: "fixture", device: "fixture", visibleDevices: "0" }, errorOwnership: null });
test("strict assessment requires complete unique per-seed and per-call evidence", () => {
  expect(parseKernelAssessment(assessment(), parsed, [42]).checks).toHaveLength(16);
  const missing = assessment(); missing.checks.pop();
  expect(() => parseKernelAssessment(missing, parsed, [42])).toThrow(/Incomplete/);
  const duplicate = assessment(); duplicate.checks[1] = duplicate.checks[0]!;
  expect(() => parseKernelAssessment(duplicate, parsed, [42])).toThrow(/Duplicate/);
  expect(() => parseKernelAssessment(assessment(), parsed, [43])).toThrow();
  expect(() => parseKernelAssessment({ ...assessment(), contractSha256: "bad" }, parsed, [42])).toThrow(/identity/);
});
test("strict assessment retains complete native failure messages", () => {
  const value = assessment();
  value.checks[0]!.message = "x".repeat(5000);
  expect(parseKernelAssessment(value, parsed, [42]).checks[0]?.message).toHaveLength(5000);
});
test("many-seed assessment validation preserves check order with linear seed lookups", () => {
  let reads = 0;
  const seeds = new Proxy(Array.from({ length: 32 }, (_, i) => i), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const value = assessment();
  value.effectiveProtocol.seeds = [...seeds];
  value.effectiveProtocol.timingSeed = 31;
  value.checks = seeds.flatMap(seed => value.checks.map(check => ({ ...check, seed }))).reverse();
  reads = 0;
  expect(parseKernelAssessment(value, parsed, seeds).checks).toEqual(value.checks);
  expect(reads).toBeLessThan(4 * seeds.length);
});
const protocol = { seeds: [42], rtol: 0, atol: 0, warmup: 5, repeat: 20 };

test("strict verdict binds the worker's effective protocol to the requested settings", () => {
  const value = { operation: "evaluate", candidateSha256: "a".repeat(64), referenceKind: "pytorch",
    timingScope: "all-device-kernels", status: "passed", error: "", referenceMs: 2, candidateMs: 1, speedup: 2,
    assessment: assessment() };
  const strict = { contract: parsed, protocol: { ...protocol, repeat: 21 } };
  expect(() => kernelVerdict(value, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, strict)).toThrow(/Effective protocol mismatch: repeat/);
});

test("strict verdict refuses not-run checks and unattributed candidate defects", () => {
  const value = { operation: "evaluate", candidateSha256: "a".repeat(64), referenceKind: "pytorch", timingScope: "all-device-kernels",
    status: "passed", error: "", referenceMs: 2, candidateMs: 1, speedup: 2, assessment: assessment() };
  expect(() => kernelVerdict(value, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, { contract: parsed, protocol })).toThrow(/timing evidence/i);
  value.assessment.checks[0]!.status = "not-run";
  expect(() => kernelVerdict(value, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, { contract: parsed, protocol })).toThrow(/Strict checks/);
  expect(() => kernelVerdict({ ...value, status: "candidate_error", referenceMs: null, candidateMs: null, speedup: null }, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, { contract: parsed, protocol })).toThrow(/evidence/);
});


test("strict performance verdict requires the observed environment identity", () => {
  const checks = { ...assessment(), environment: { ...assessment().environment, driver: null } };
  const value = { operation: "evaluate", candidateSha256: "a".repeat(64), referenceKind: "pytorch", timingScope: "all-device-kernels",
    status: "passed", error: "", referenceMs: 2, candidateMs: 1, speedup: 2, assessment: checks };
  expect(() => kernelVerdict(value, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, { contract: parsed, protocol })).toThrow(/environment/);
});

test.each([true, false])("strict timing matches both timers to the input policy and iteration counts (%s)", inputUnmodified => {
  const taskContract = { ...parsed, inputUnmodified };
  const checks = assessment();
  checks.contractSha256 = kernelContractDigest(taskContract);
  checks.effectiveProtocol.warmup = 1;
  checks.effectiveProtocol.repeat = 1;
  const value = { operation: "evaluate", candidateSha256: "a".repeat(64), referenceKind: "pytorch", timingScope: "all-device-kernels",
    status: "passed", error: "", referenceMs: 0.001, candidateMs: 0.001, speedup: 1, assessment: checks };
  const sample = (side: string) => ({
    csvPath: `profile-${side}/kernel_details.csv`, csvSha256: "0".repeat(64),
    tracePath: `profile-${side}/trace_view.json`, traceSha256: "0".repeat(64), warmup: 1, repeat: 1, meanMs: 0.001,
    rows: [0, 1].map(step => ({ step, device: "0", stream: "1", name: "work", startUs: step, durationUs: 1 })),
  });
  const unprepared = { schemaVersion: 2, method: "profiler-flow/v1", reference: sample("reference"), candidate: sample("candidate") };
  const verdict = (result: unknown) => kernelVerdict(result, value.candidateSha256, "pytorch", [{ path: "c.py", sha256: value.candidateSha256 }], false, { contract: taskContract, protocol: { ...protocol, warmup: 1, repeat: 1 } });
  expect(() => verdict(value)).toThrow(/timing evidence/i);
  const prepared = { ...unprepared, reference: { ...unprepared.reference, stepLayout: "prepare-then-run" },
    candidate: { ...unprepared.candidate, stepLayout: "prepare-then-run" } };
  const matching = inputUnmodified ? unprepared : prepared;
  expect(() => verdict({ ...value, timingEvidence: inputUnmodified ? prepared : unprepared })).toThrow(/prepare-then-run/);
  expect(verdict({ ...value, timingEvidence: matching }).passed).toBe(true);
  const differentRepeat = (side: typeof matching.reference) => ({ ...side, repeat: 2,
    rows: [...side.rows, { ...side.rows[1]!, step: 2, startUs: 2 }] });
  expect(() => verdict({ ...value, timingEvidence: { ...matching, reference: differentRepeat(matching.reference),
    candidate: differentRepeat(matching.candidate) } })).toThrow(/warmup or repeat mismatch/);
});

test("kernel contract accepts every supported tensor dtype for inputs and outputs", () => {
  for (const dtype of KERNEL_TENSOR_DTYPES) {
    const value = { ...contract, inputs: [{ shape: [2, 4], dtype, contiguous: true }],
      output: { shape: [2, 2, 2], dtype, contiguous: true, independent: true } };
    expect(parseKernelContract(value)).toEqual(value);
  }
});

test("kernel contract accepts mixed integer and floating input dtypes", () => {
  const value = { ...contract,
    inputs: [{ shape: [2, 4], dtype: "int64", contiguous: true }, { shape: [4], dtype: "int32", contiguous: true },
      { shape: [2, 4], dtype: "float32", contiguous: true }],
    output: { shape: [2, 2, 2], dtype: "float32", contiguous: true, independent: true } };
  expect(parseKernelContract(value)).toEqual(value);
});

test("kernel contract rejects dtypes outside the supported vocabulary and reports the observed value", () => {
  for (const dtype of ["half", "torch.float32", "fp32", "float8_e4m3fn", null, 42]) {
    expect(() => parseKernelContract({ ...contract, inputs: [{ shape: [2, 4], dtype, contiguous: true }] }))
      .toThrow(`contract tensor.dtype must be one of ${KERNEL_TENSOR_DTYPES.join(", ")}; got ${String(dtype)}`);
  }
});

test("widening dtype validation preserves the existing float16 contract digest", () => {
  expect(kernelContractDigest(parseKernelContract(contract))).toBe("0e8faa830613ce13b8e10ad4838e327d6c0f99944b19455445a9802516bd077a");
});
