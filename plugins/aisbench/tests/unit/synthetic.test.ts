import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseWorkload } from "../../config.js";
import { parseNativeConfig } from "../../native-config.js";
import { parseAisbenchSummary } from "../../evidence.js";
import { AisbenchBenchmark } from "../../native-benchmark.js";

test("GSM8K generates fixed prompts only when the dataset specifies inputTokens", () => {
  const base = { datasets: "gsm8k_gen", maxOutputTokens: 1024, dataCount: 208, concurrency: [1, 8], measurementMode: "performance" };
  const original = parseNativeConfig(base);
  expect(original.datasets).toEqual([{ name: "gsm8k_gen" }]);
  expect(original.syntheticText).toBeUndefined();
  expect(original.maxOutputTokens).toBe(1024);

  for (const stream of [true, false]) {
    const flat = parseNativeConfig({ ...base, datasetInputTokens: 1024, stream });
    const generated = parseNativeConfig({
      syntheticText: true, syntheticWorkload: { dataset: "gsm8k", inputLength: 1024, outputLength: 1024, testType: stream ? "stream" : "text" },
      dataCount: 208, concurrency: [1, 8], measurementMode: "performance",
    });
    expect(flat).toEqual(generated);
    expect(parseNativeConfig(flat)).toEqual(flat);
  }
  for (const warmups of [0, 8]) {
    const parsed = parseNativeConfig({ ...base, datasetInputTokens: 4096, fixedLengthWarmups: warmups });
    expect(parsed.syntheticWorkload?.warmups).toBe(warmups);
    expect(parseNativeConfig(parsed)).toEqual(parsed);
  }
  for (const requestRate of [0, 2, 2.5]) {
    const parsed = parseNativeConfig({ ...base, datasetInputTokens: 4096, requestRate });
    expect(parsed.syntheticWorkload?.requestRate).toBe(requestRate);
    expect(parseNativeConfig(parsed)).toEqual(parsed);
  }
  for (const warmups of [-1, 0.5, "8", null]) {
    expect(() => parseNativeConfig({ ...base, datasetInputTokens: 4096, fixedLengthWarmups: warmups })).toThrow(/warmups/);
  }
  expect(() => parseNativeConfig({ ...base, datasetInputTokens: 0 })).toThrow(/inputTokens/);
  expect(() => parseNativeConfig({ ...base, datasetInputTokens: 1024, maxOutputTokens: null })).toThrow(/outputTokens/);
  expect(() => parseNativeConfig({ ...base, datasetInputTokens: 1024, datasets: "textvqa_gen_base64" })).toThrow(/requires dataset: gsm8k_gen/);
  expect(() => parseNativeConfig({ ...base, datasetInputTokens: 1024, backend: "vllm_api_general_chat" })).toThrow(/Completions backend/);
});

test("GSM8K source selection survives native task serialization with and without shared prefixes", () => {
  for (const workload of [
    { dataset: "gsm8k", inputLength: 4096, outputLength: 512 },
    { prefixCache: { enabled: true }, inputLength: 4096, outputLength: 512 },
  ]) {
    const parsed = parseNativeConfig({ syntheticText: true, syntheticWorkload: workload, concurrency: [1, 8] });
    expect(parsed.syntheticWorkload?.dataset).toBe("gsm8k");
    expect(parseNativeConfig(parsed)).toEqual(parsed);
  }
  expect(parseNativeConfig({ syntheticText: true }).syntheticWorkload?.dataset).toBe("synthetic");
});

test("synthetic workload identifies its source and requires full measured token counts", async () => {
  const workload = parseWorkload({ dataset: "synthetic", inputLength: 4096, outputLength: 2048, dataCount: 1320, concurrency: 330, warmups: 8 });
  const benchmark = new AisbenchBenchmark(parseNativeConfig({ syntheticText: true, syntheticWorkload: workload }), { services: {}, configDirectory: ".", resolvePath: p => p });
  expect((await benchmark.resolveSource(null, new AbortController().signal)).source).toBe("aisbench");
  const row = { total_req: "1320", failed_req: "0.0", total_input_tokens: "5406720", total_output_tokens: "2703360", qps: "2", output_throughput: "4096", "TTFT P90": "16", "TPOT SLO_P90": "68", "E2EL P90": "150000" };
  const summary = { schemaVersion: 1, kind: "aisbench", workload, bundleDigest: "b".repeat(64), aisbenchVersion: "test", rows: [row] };
  expect(parseAisbenchSummary(summary).workload).toEqual(workload);
  for (const change of [{ failed_req: "1" }, { total_output_tokens: "100" }, { "TPOT SLO_P90": "NaN" }])
    expect(() => parseAisbenchSummary({ ...summary, rows: [{ ...row, ...change }] })).toThrow();
  expect(() => parseWorkload({ dataset: "synthetic", warmups: -1 })).toThrow();
  expect(() => parseWorkload({ dataset: "synthetic", prefixCache: { enabled: true } })).toThrow();
  expect(() => parseWorkload({ warmups: 8 })).toThrow();
});

test("native synthetic configuration and CSV parsing without AISBench or a model", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-X", "utf8", "-B", fileURLToPath(new URL("../fixtures/check-synthetic.py", import.meta.url))], { encoding: "utf8" });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
