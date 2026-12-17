import { measurementPath } from "../fixtures/results/measurement-path.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { expect, test } from "vitest";
import { runCli } from "../../src/cli/main.js";

test("vLLM constrained completions keep scoreless SIDs, isolate failures and report offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vllm-gr-"));
  const previous = process.env.PYTHONPATH;
  process.env.PYTHONPATH = fileURLToPath(new URL("../fixtures/recommendation/tokenizer-stub/", import.meta.url));
  const sent: unknown[] = [];
  const events: string[] = [];
  let invalid = false;
  const server = createServer(async (req, res) => {
    const body = await text(req);
    events.push(req.url!);
    if (req.url === "/metrics") return res.end("vllm:num_requests_running 1\\n");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "onerec" }] }));
    if (req.url === "/v1/completions") {
      sent.push(JSON.parse(body));
      return res.end(JSON.stringify({ choices: [{ text: invalid ? "<s_a_999>" : "<|sid_begin|><s_a_0><s_b_0><s_c_0><|sid_end|>", finish_reason: "length" }],
        usage: { prompt_tokens: 3, completion_tokens: 5 } }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  try {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No port");
    await mkdir(join(dir, "tokenizer"));
    await writeFile(join(dir, "tokenizer", "vocab.json"), JSON.stringify({ "<s_a_0>": 151669, "<s_b_0>": 159861, "<s_c_0>": 168053 }));
    for (const [name, value] of Object.entries({ p1: {"0": [0]}, p2: {"0,0": [0]}, prompts: ["abc"] }))
      await writeFile(join(dir, name), JSON.stringify(value));
    const sha = async (name: string) => createHash("sha256").update(await readFile(join(dir, name))).digest("hex");
    const digest = "sha256:" + "a".repeat(64);
    const manifest = { prefix1Sha256: await sha("p1"), prefix2Sha256: await sha("p2"), tableSha256: "b".repeat(64),
      digests: { artifact: digest, tokenizer: digest } };
    const manifestPath = join(dir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify({ ...manifest, prefix2Sha256: "0".repeat(64) }));
    const yaml = join(dir, "experiment.yaml");
    await writeFile(yaml, stringify({ protocol: "infer-engine", benchmark: { name: "recommendation", config: { constraintManifest: manifestPath } }, evaluation: { target: { service: { engine: "vllm", model: "onerec", traceDirectory: join(dir, "trace"), base_url: "http://127.0.0.1:" + addr.port },
      load: { tokenizer: join(dir, "tokenizer"), recommendation: { pythonExecutable: execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim() } } }, collect: "all", profiling: { exclusive: true, preset: "timeline", exportTimeoutSeconds: 1 }, workload: { type: "custom", inputs: [{ length: 3, file: "prompts" }], prefix1File: "p1", prefix2File: "p2", warmup: 1, requests: 2 } },
      output: { directory: join(dir, "runs") } }));
    const out: string[] = [], errors: string[] = [];
    const io = { out: (s: string) => out.push(s), error: (s: string) => errors.push(s) };
    expect(await runCli(["run", yaml, "--api-key", "EMPTY", "--dry-run"], io)).not.toBe(0);
    expect(errors.join("\n")).toContain("differs from prefix2");
    await writeFile(manifestPath, JSON.stringify(manifest));
    expect(await runCli(["run", yaml, "--api-key", "EMPTY", "--dry-run"], io), errors.join("\\n")).toBe(0);
    expect(events).toEqual([]);
    await runCli(["run", yaml, "--api-key", "EMPTY"], io);
    const run = out.at(-1)!;
    const metric = async (path: string) => JSON.parse(await readFile(join(path, "metrics/recommendation/performance.json"), "utf8")).data.points[0].performance.values;
    expect(await metric(run), await readFile(join(run, "report.md"), "utf8") + errors.join("\n")).toMatchObject({ valid: true, successfulRequests: 2, resetOk: null, client: { scoresFiniteRequests: null, outputTokens: 6 } });
    expect(sent[0]).toMatchObject({ model: "onerec", n: 128, max_tokens: 5, vllm_xargs: { result_width: 1 } });
    expect(events).toContain("/start_profile");
    expect(events.some(e => e.includes("gr_counters"))).toBe(false);
    const raw = await readFile(join(await measurementPath(run, "L3-c1"), "performance/outputs/session.jsonl"), "utf8");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.phase)).toEqual(["warmup", "measure", "measure"]);
    expect(rows[1]).toMatchObject({ inputTokens: 3, sidComponentCount: 3, outputTokens: 3, httpMaxTokens: 5,
      scoresFinite: null, serviceUsage: { prompt_tokens: 3, completion_tokens: 5 } });
    const before = await readFile(join(run, "report.md"), "utf8");
    invalid = true;
    await runCli(["run", yaml, "--api-key", "EMPTY"], io);
    expect(await metric(out.at(-1)!)).toMatchObject({ valid: false, successfulRequests: 0, p50Ms: null });
    await new Promise<void>(done => server.close(() => done()));
    expect(await runCli(["report", run], io)).toBe(0);
    expect(await readFile(join(run, "report.md"), "utf8")).toBe(before);
  } finally {
    if (previous === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = previous;
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);
