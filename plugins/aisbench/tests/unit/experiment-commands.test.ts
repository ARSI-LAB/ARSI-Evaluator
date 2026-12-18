import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { checkInferenceService, loadConfig, runPythonProbe, type DoctorContext } from "arsi-evaluator";
import { aisbenchCommands } from "../../experiment-commands.js";
import { parseNativeConfig, type NativeConfig } from "../../native-config.js";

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

test("doctor resolves all caller-managed SSH trust files", async () => {
  const ctx = await context();
  const driverConfig = ctx.experiment.components.driver?.config as Record<string, any>;
  const ssh = driverConfig.remote.ssh as Record<string, unknown>;
  ssh.identityFile = "trust/key";
  ssh.knownHostsFile = "trust/known_hosts";
  ssh.sshConfigFile = "trust/config";
  vi.mocked(runPythonProbe).mockClear();

  await aisbenchCommands.doctor!(parseNativeConfig({ datasets: "gsm8k_gen", datasetInputTokens: 1024,
    measurementMode: "performance" }), ctx);

  expect(runPythonProbe).toHaveBeenLastCalledWith(
    expect.objectContaining({ sshArgs: expect.arrayContaining([
      "-i", resolve("/config", "trust/key"),
      "-o", `UserKnownHostsFile=${resolve("/config", "trust/known_hosts")}`,
      "-F", resolve("/config", "trust/config"),
      "StrictHostKeyChecking=yes",
    ]) }),
    expect.any(String), expect.any(Object), ctx.signal);
});

test("fixed GSM8K previews the per-pass warmup count for every concurrency", async () => {
  const ctx = await context();
  const settings = ctx.experiment.benchmark.config;
  expect(settings.fixedLengthWarmups).toBe(0);
  for (const mode of ["performance", "all", "profiling"] as const) {
    const config = parseNativeConfig({ ...settings, fixedLengthWarmups: 8, measurementMode: mode,
      ...(mode === "performance" ? {} : { serviceProfiler: { exclusive: true, traceDirectory: "/traces" } }) });
    const preview = aisbenchCommands.inspect!(config, ctx)!;
    const counts = mode === "all" ? ["8", "0"] : [mode === "performance" ? "8" : "0"];
    expect(preview.plannedCommands.map(({ point, argv }) =>
      [point, argv[argv.indexOf("--num-warmups") + 1]])).toEqual(["c1", "c8"].flatMap(point => counts.map(count => [point, count])));
  }
});

test.each(["dataset", "native"])("%s pressure previews match the runner for each concurrency and pass", async type => {
  const ctx = await context();
  ctx.experiment.services.default = { ...ctx.experiment.services.default!, name: "vl", endpoint: "https://example.invalid/proxy/v1" };
  if (!ctx.experiment.components.driver) throw new Error("Expected driver");
  ctx.experiment.components.driver.config.tokenizerPath = "/vl";
  const dataset = "textvqa_gen_base64";
  const backend = "vllm_api_general_chat";
  const selection = type === "native" ? { nativeArgs: ["--models", backend, "--datasets", dataset] } : { backend, datasets: dataset };
  const fixture = fileURLToPath(new URL("../fixtures/native-argv.py", import.meta.url));
  for (const mode of ["performance", "profiling", "all"] as const) {
    const config = parseNativeConfig({ ...selection, pressureSeconds: 30, concurrency: [1, 8], dataCount: [12, 4],
      requestRate: 0, warmups: 2, maxOutputTokens: 64, generationParams: { temperature: 0 }, measurementMode: mode,
      ...(mode === "performance" ? {} : { serviceProfiler: { exclusive: true, traceDirectory: "/traces" } }) });
    const preview = aisbenchCommands.inspect!(config, ctx)!;
    const expected = [];
    for (const [batch, requests] of [[1, 12], [8, 4]] as const) {
      for (const phase of mode === "all" ? ["performance", "profiling"] : [mode]) {
        const native: NativeConfig = { ...config, concurrency: [batch], dataCount: [requests] };
        if (phase === "profiling") {
          delete native.pressureSeconds;
          native.warmups = 0;
          native.dataCount = [Math.min(batch, requests)];
        }
        const args: string[] = JSON.parse(execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", fixture],
          { input: JSON.stringify(native), encoding: "utf8" }));
        expect(args.filter(arg => arg.startsWith("--pressure"))).toEqual(phase === "performance" ? ["--pressure", "--pressure-time=30"] : []);
        expected.push({ point: "c" + batch, phase, argv: ["ais_bench", ...args] });
      }
    }
    expect(preview.plannedCommands.map(command => ({ ...command,
      argv: command.argv.filter(arg => arg !== "--api-key=[redacted]").map(arg => arg.replace("<remote-job>", "/job/run")),
    }))).toEqual(expected);
  }
});

test("native inspection and the Python runner agree on service binding, argument order and concurrency", async () => {
  const ctx = await context();
  ctx.experiment.services.default = { ...ctx.experiment.services.default!, name: "vl", endpoint: "https://[::1]:8443/proxy/v1/completions/" };
  if (!ctx.experiment.components.driver) throw new Error("Expected driver");
  ctx.experiment.components.driver.config.tokenizerPath = "/vl";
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

test("offline dataset previews identify options resolved by the installed parser", async () => {
  const ctx = await context();
  const config = parseNativeConfig({ backend: "vllm_api_stream_chat", datasets: "textvqa_gen_base64", stream: true,
    options: { "extra-label": ["a", "b"] }, measurementMode: "performance" });
  const preview = aisbenchCommands.inspect!(config, ctx)!;
  expect(preview.plannedCommands).toMatchObject([{ phase: "performance", parserOptions: { stream: true, options: config.options } }]);
  expect(preview.plannedCommands[0]?.argv).not.toContain("--pressure");
});
