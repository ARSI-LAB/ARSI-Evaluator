import { measurementPath } from "../fixtures/results/measurement-path.js";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { text } from "node:stream/consumers";
import { stringify } from "yaml";
import { expect, test } from "vitest";
import { runCli } from "../../src/cli/main.js";

test.each(["all", "profiling", "stop-error", "invalid-performance", ...(process.platform === "win32" ? [] : ["full-hardware"])])(
  "recommendation %s preserves ordered windows and independently verifiable evidence", async mode => {
    const root = await mkdtemp(join(tmpdir(), "gr-phases-"));
    let trace = "", active = false;
    const events: string[] = [];
    const server = createServer(async (req, res) => {
      const body = await text(req);
      if (req.url === "/npu/metrics") {
        const series = ["utilization_percent", "aicore_utilization_percent", "hbm_usage_percent", "hbm_capacity_megabytes",
          "hbm_bandwidth_percent", "power_watts", "temperature_celsius"].flatMap(name => [0, 4].map(device =>
          `ascend_npu_${name}{device_id="${device}",chip_id="0"} 20`));
        return res.end(series.join("\n") + "\n");
      }
      if (req.url === "/metrics") return res.end("sglang:num_running_reqs 1\nsglang:num_queue_reqs 0\nsglang:token_usage 0.25\n");
      if (req.url === "/start_profile") {
        events.push("start");
        active = true;
        trace = join(JSON.parse(body).output_dir, "rank0_ascend_pt", "ASCEND_PROFILER_OUTPUT");
      } else if (req.url === "/stop_profile") {
        events.push("stop");
        if (mode === "stop-error") { res.statusCode = 500; return res.end(); }
        active = false;
        await mkdir(trace, { recursive: true });
        await writeFile(join(trace, "op_statistic.csv"), "OP Type,Count,Total Time(us)\nmm,2,100\n");
        await writeFile(join(trace, "kernel_details.csv"), "Name,Duration(us),Wait Time(us)\nk,10,5\n");
      } else if (req.url === "/v1/gr/beam_search") {
        events.push(active ? "profiled" : "ordinary");
        return res.end(JSON.stringify({ choices: [{ output_ids: mode === "invalid-performance" ? [] : [151669, 159861, 168053], score: 0 }] }));
      }
      res.end(JSON.stringify({ shared_prefix_forward: 1, decode_forward: 2 }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const priorPath = process.env.PATH;
    try {
      if (mode === "full-hardware") {
        await writeFile(join(root, "npu-smi"), "#!/bin/sh\necho '4 0 0 Ascend'\n", { mode: 0o755 });
        await copyFile(new URL("../fixtures/recommendation/controlled-msprof.py", import.meta.url), join(root, "msprof"));
        await chmod(join(root, "msprof"), 0o755);
        process.env.PATH = root + delimiter + priorPath;
      }
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("No fixture port");
      await Promise.all([["p1", '{"0":[0]}'], ["p2", '{"0,0":[0]}'], ["inputs", '["one","two"]']].map(
        ([name, data]) => writeFile(join(root, name!), data!)));
      const yaml = join(root, "experiment.yaml");
      await writeFile(yaml, stringify({ protocol: "infer-engine", hardware: "npu",
        benchmark: { name: "recommendation" }, evaluation: { target: { service: { model: "fixture", base_url: "http://127.0.0.1:" + addr.port, engine: "sglang", ...(mode === "full-hardware" ? { devices: [4] } : {}), traceDirectory: join(root, "server"),
          telemetry: { ascend: { endpoint: "http://127.0.0.1:" + addr.port + "/npu", deviceId: 4, chipId: 0 } } },
          load: { recommendation: { pythonExecutable: execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim() } } }, workload: { type: "custom", inputs: [{ length: 128, file: "inputs" }],
          prefix1File: "p1", prefix2File: "p2", requests: 2, warmup: 1 }, concurrency: [1, 2], collect: mode === "profiling" ? "profiling" : "all", profiling: { exclusive: true, preset: "full", requests: 2, exportTimeoutSeconds: 10 } },
        output: { directory: join(root, "results") } }));
      const out: string[] = [], errors: string[] = [];
      const io = { out: (s: string) => out.push(s), error: (s: string) => errors.push(s) };
      expect(await runCli(["run", yaml, "--api-key", "EMPTY", "--dry-run"], io), errors.join("\n")).toBe(0);
      expect(events).toEqual([]);
      const rc = await runCli(["run", yaml, "--api-key", "EMPTY"], io);
      const run = out.at(-1)!;
      const report = await readFile(join(run, "report.md"), "utf8");
      const samples = await readFile(join(await measurementPath(run, "L128-c1"), "performance/outputs/session.jsonl"), "utf8").catch(() => "");
      expect(rc, samples + "\n" + errors.join("\n") + "\n" + report).toBe(["stop-error", "invalid-performance"].includes(mode) ? 1 : 0);
      const files = JSON.parse(await readFile(join(run, "metrics/index.json"), "utf8")).files;
      if (mode !== "profiling") {
        expect(JSON.parse(await readFile(join(run, "metrics/service/requests.json"), "utf8")).data.status["L128-c1"], samples).toBe(mode === "invalid-performance" ? "unavailable" : "measured");
        expect(JSON.parse(await readFile(join(run, "metrics/engine/engine.json"), "utf8")).data.status["L128-c1"]).toBe("measured");
        const resources = JSON.parse(await readFile(join(run, "metrics/resource/npu.json"), "utf8"));
        const device = resources.data.points[0].performance.values.devices[0];
        expect(device).toMatchObject({ status: "measured", deviceId: 4, chipId: 0 });
        expect(Object.keys(device.series)).toHaveLength(7);
        expect(Object.keys(device.series).every(label => label.includes('device_id="4"'))).toBe(true);
      } else expect(files["service/requests"]).toBeUndefined();
      if (mode === "stop-error") {
        expect(events).toEqual(["ordinary", "ordinary", "ordinary", "ordinary", "start", "profiled", "profiled", "stop"]);
        expect(JSON.parse(await readFile(join(run, "metrics/recommendation/profiling.json"), "utf8")).data.status["L128-c2"]).toBe("unavailable");
      } else if (mode === "invalid-performance") {
        expect(events).not.toContain("start");
      } else {
        const ordinary = mode !== "profiling" ? Array(4).fill("ordinary") : ["ordinary"];
        const point = [...ordinary, "start", "profiled", "profiled", "stop"];
        expect(events).toEqual([...point, ...point]);
        expect(JSON.parse(await readFile(join(run, "metrics/execution/operators.json"), "utf8")).data.status["L128-c2"]).not.toBe("unavailable");
        expect(JSON.parse(await readFile(join(run, "metrics/hardware/hbm.json"), "utf8")).data.status["L128-c1"]).toBe(mode === "full-hardware" ? "measured" : "unavailable");
        if (mode === "full-hardware") {
          const hbm = JSON.parse(await readFile(join(run, "metrics/hardware/hbm.json"), "utf8"));
          expect(hbm.data.points[0].profiling.values.devices[0]).toMatchObject({ physicalDevice: 4, logicalDevice: 0 });
          const args = await readFile(join(await measurementPath(run, "L128-c1"), "profiling/trace/msprof/args.json"), "utf8");
          expect(JSON.parse(args)).toEqual(expect.arrayContaining(["--sys-devices=0", "--sys-hardware-mem=on", "--aic-metrics=L2Cache"]));
        }
        const details = JSON.parse(await readFile(join(run, "metrics", files["recommendation/profiling"].path), "utf8"));
        expect(details.data.points[0].profiling.values.profile).toMatchObject({ requests: 2, counters: { decode_forward: 2 },
          exports: [{ kernelCount: 1, smallKernels: expect.any(Object) }] });
      }
      await new Promise<void>(done => server.close(() => done()));
      expect(await runCli(["report", run], io), errors.join("\n")).toBe(0);
      expect(await readFile(join(run, "report.md"), "utf8")).toBe(report);
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      if (server.listening) await new Promise<void>(done => server.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }, 120000);
