import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { checkInferenceService, loadConfig, runPythonProbe, type DoctorContext } from "arsi-evaluator";
import { aisbenchCommands } from "../../experiment-commands.js";
import { parseNativeConfig } from "../../native-config.js";

vi.mock("arsi-evaluator", async importOriginal => ({
  ...await importOriginal<typeof import("arsi-evaluator")>(),
  runPythonProbe: vi.fn(async () => {}), checkInferenceService: vi.fn(async () => {}),
}));

async function context(): Promise<DoctorContext> {
  const file = fileURLToPath(new URL("../../playbook/08-gsm8k-completions.yaml", import.meta.url));
  const { experiment } = await loadConfig(file, {}, { MODEL_API_KEY: "test-key" });
  return { experiment, directory: "/config", origins: {}, signal: new AbortController().signal, check: async (_name, probe) => { await probe(); } };
}

test("doctor uses the resolved generator and probes the selected load environment", async () => {
  const ctx = await context();
  for (const [config, requiresGenerator] of [
    [{ datasets: "gsm8k_gen", datasetInputTokens: 1024 }, true],
    [{ syntheticText: true, syntheticWorkload: { prefixCache: { enabled: true } } }, true],
    [{ datasets: "gsm8k_gen" }, false], [{ syntheticText: true }, false],
  ] as const) {
    await aisbenchCommands.doctor!(parseNativeConfig({ ...config, measurementMode: "performance" }), ctx);
    expect(runPythonProbe).toHaveBeenLastCalledWith(
      expect.objectContaining({ sshArgs: expect.arrayContaining(["load-host"]), python: "/opt/aisbench/bin/python" }),
      expect.stringContaining("ais_bench_prefix_cache"), { version: "3.1.0", gsm8k: requiresGenerator }, ctx.signal);
  }
  expect(checkInferenceService).toHaveBeenCalledTimes(4);
});

test("fixed GSM8K previews the per-pass warmup count for every concurrency", async () => {
  const ctx = await context();
  const settings = ctx.experiment.benchmark.config;
  expect(settings.fixedLengthWarmups).toBe(0);
  for (const [mode, expected] of [["performance", "8"], ["all", "8"], ["profiling", "0"]] as const) {
    const config = parseNativeConfig({ ...settings, fixedLengthWarmups: 8, measurementMode: mode,
      ...(mode === "performance" ? {} : { serviceProfiler: { traceDirectory: "/traces" } }) });
    const preview = aisbenchCommands.inspect!(config, ctx)!;
    expect(preview.plannedCommands.map(({ point, argv }) =>
      [point, argv[argv.indexOf("--num-warmups") + 1]])).toEqual([["c1", expected], ["c8", expected]]);
  }
});

test("native inspection and the Python runner agree on service binding, argument order and concurrency", async () => {
  const ctx = await context();
  ctx.experiment.services.default = { ...ctx.experiment.services.default!, name: "vl", endpoint: "https://[::1]:8443/proxy/v1/completions/" };
  ctx.experiment.solver.config.tokenizerPath = "/vl";
  const nativeArgs = ["--models", "vllm_api_general", "--datasets", "gsm8k_gen", "--debug", "--debug"];
  const native = parseNativeConfig({ nativeArgs, concurrency: [1, 8] });
  const preview = aisbenchCommands.inspect!(native, ctx)!;
  const fixture = fileURLToPath(new URL("../fixtures/native-argv.py", import.meta.url));
  for (const [index, batch] of [1, 8].entries()) {
    const actual = JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", fixture, "https://[::1]:8443/proxy/"], {
      input: JSON.stringify({ ...native, concurrency: [batch] }), encoding: "utf8",
    }));
    const argv = preview.plannedCommands[index]!.argv.slice(1).filter(arg => arg !== "--api-key=[redacted]");
    expect(argv.map(arg => arg.replace("<remote-job>", "/job/run"))).toEqual(actual);
  }
  const file = parseNativeConfig({ remoteConfigFile: "/configs/bench.py", measurementMode: "performance", nativeConcurrency: true });
  expect(aisbenchCommands.inspect!(file, ctx)?.plannedCommands[0]).toMatchObject({ point: "configured", argv: [
    "ais_bench", "/configs/bench.py", "--mode", "perf", "--work-dir", "<remote-job>/outputs", "--path", "/vl",
  ] });
});
