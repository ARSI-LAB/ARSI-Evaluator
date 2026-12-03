import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { parseKernelConfig, parseKernelManifest } from "../../src/plugins/benchmarks/operator/kernel/index.js";
import { kernelFullCallVerdict } from "../../src/plugins/benchmarks/operator/kernel/full-call.js";

test("full-call replay locks a separate task adapter and measures one selected seed", () => {
  expect(parseKernelConfig({ operation: "full-call", manifest: "tasks.json" }).seeds).toEqual([0]);
  expect(() => parseKernelConfig({ operation: "full-call", manifest: "tasks.json", seeds: [4, 5] })).toThrow(/single seed/i);
  const task = { id: "case", candidate: "src/kernel.py", candidateRoot: "src", problem: "problem.py", referenceKind: "pytorch", replay: "replay.py" };
  expect(parseKernelManifest({ tasks: [task] })[0]?.replay).toBe("replay.py");
  expect(() => parseKernelManifest({ tasks: [{ ...task, replay: "src/kernel.py" }] })).toThrow(/replay/);
});

test("native full-call verdict distinguishes precision failures, infrastructure errors and invalid samples", () => {
  const expected = { caseId: "case", seed: 42, warmup: 1, repeat: 2, rtol: .001, atol: .001, candidateSha256: "a".repeat(64), replaySha256: "b".repeat(64), referenceKind: "pytorch" };
  const fullCall = { ...expected, precisionPassed: true, invocationIds: ["i0"], samplesMs: [1, 3], meanMs: 2,
    environment: { python: "v", torch: "v", torchNpu: "v", triton: "v", cann: "v", driver: "v", device: "npu", visibleDevices: "0" } };
  const value = { ...expected, operation: "full-call", timingScope: "all-invocations-npu-events", status: "passed", error: "", fullCall };
  expect(kernelFullCallVerdict(value, expected)).toMatchObject({ passed: true, details: { protocol: "kernel-full-call/v1", fullCall: { samplesMs: [1, 3], meanMs: 2 } } });
  const nativeOnly = { ...value, fullCall: { ...fullCall, environment: { ...fullCall.environment, triton: null } } };
  expect(kernelFullCallVerdict(nativeOnly, expected).passed).toBe(true);
  expect(() => kernelFullCallVerdict({ ...value, fullCall: { ...fullCall, environment: { ...fullCall.environment, driver: null } } }, expected)).toThrow();
  for (const patch of [{ samplesMs: [1] }, { samplesMs: [0, 4] }, { meanMs: 3 }, { seed: 0 }, { replaySha256: "wrong" }, { invocationIds: ["a", "a"] }])
    expect(() => kernelFullCallVerdict({ ...value, fullCall: { ...fullCall, ...patch } }, expected)).toThrow();
  expect(kernelFullCallVerdict({ ...value, status: "incorrect", error: "mismatch", fullCall: { ...fullCall, precisionPassed: false, meanMs: null, samplesMs: [] } }, expected).passed).toBe(false);
  const abi = { ...value, status: "incorrect", error: "missing recorded argument", fullCall: {
    ...fullCall, precisionPassed: false, meanMs: null, samplesMs: [], invocationIds: [],
    candidateAbiFailure: { hook: "launch", invocationId: "record-3" },
  } };
  expect(kernelFullCallVerdict(abi, expected)).toMatchObject({ passed: false,
    details: { fullCall: { candidateAbiFailure: { hook: "launch", invocationId: "record-3" }, invocationIds: [] } } });
  expect(() => kernelFullCallVerdict({ ...abi, fullCall: { ...abi.fullCall, candidateAbiFailure: undefined } }, expected)).toThrow();
  expect(() => kernelFullCallVerdict({ ...value, status: "infrastructure_error" }, expected)).toThrow(/infrastructure/);
});

const python = process.platform === "win32" ? "python" : "python3";
test.skipIf(spawnSync(python, ["--version"]).status !== 0)("whole-call NPU timing includes output reset and checks the recorded precision cases", () => {
  execFileSync(python, [fileURLToPath(new URL("./test_kernel_full_call.py", import.meta.url))], {timeout: 5000});
});
