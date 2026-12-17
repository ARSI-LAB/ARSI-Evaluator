import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { captureServiceProfile as captureAgentXProfile } from "../../src/runtimes/agentx/service-profile.js";
import { resolveAgentXPython } from "../../src/runtimes/agentx/runtime.js";

const python = await resolveAgentXPython(undefined, AbortSignal.timeout(15000)).catch(() => undefined);

test.skipIf(!python)("keeps Ascend counter scopes and uses only successful multi-token requests for TPOT", async () => {
  await promisify(execFile)(python?.executable ?? "python", ["-B", resolve("tests/fixtures/agentx/check-tuning.py"),
    resolve("src/runtimes/agentx/assets")]);
});

test.skipIf(!python).each(["device", "host", "replay error", "no export", "start rejected"])("AgentX profiler control and evidence for %s", async kind => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/agentx-service-profile-"));
  const key = "private-test-token";
  const calls: string[] = [];
  let output = "";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.headers.authorization !== "Bearer " + key) { response.writeHead(403).end(); return; }
    calls.push(request.method + " " + request.url);
    if (request.url === "/proxy/start_profile") {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      output = body.output_dir;
      if (kind === "start rejected") { response.writeHead(404).end(); return; }
      if (body.activities.join() !== "CPU,NPU") { response.writeHead(400).end(); return; }
    } else if (request.url === "/proxy/stop_profile" && ["host", "device"].includes(kind)) {
      const directory = join(output, "rank0", "ASCEND_PROFILER_OUTPUT");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "op_statistic.csv"), "OP Type,Count,Total Time(us)\n" + key + ",2," + (kind === "device" ? "42" : "0") + "\n");
      if (kind === "device") await writeFile(join(directory, "kernel_details.csv"), "Name,Duration(us),Wait Time(us)\nMatMul,10,2\n");
    }
    response.writeHead(200).end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing fixture address");
    const destination = join(root, "trace");
    const measured = captureAgentXProfile({ exclusive: true, endpoint: `http://127.0.0.1:${addr.port}/proxy/v1`, key,
      directory: root, destination, exportTimeoutSeconds: 2, signal: AbortSignal.timeout(15000) }, async () => {
      calls.push("load");
      if (kind === "replay error") throw new Error("controlled replay error");
      return 123;
    });
    if (kind === "device" || kind === "host") {
      expect(await measured).toMatchObject({ measurement: 123, profile: { status: kind === "device" ? "measured" : "host-only",
        exports: [{ deviceEvidence: kind === "device", operatorDeviceUs: kind === "device" ? 42 : null,
          kernelCount: kind === "device" ? 1 : null, kernelWaitUs: kind === "device" ? 2 : null }] } });
      expect(await readFile(join(destination, "rank0", "ASCEND_PROFILER_OUTPUT", "op_statistic.csv"), "utf8")).not.toContain(key);
    } else {
      await expect(measured).rejects.toThrow(kind === "start rejected" ? /404/u : kind === "replay error" ? /controlled replay error/u : /stable Ascend export/u);
    }
    expect(calls).toEqual(kind === "start rejected" ? ["POST /proxy/start_profile"] : ["POST /proxy/start_profile", "load", "POST /proxy/stop_profile"]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!python)("vLLM profiles only new ranks and computes same-rank overlap independently of the host API", async () => {
  const root = await mkdtemp(resolve(".scratch/vllm-profile-"));
  const trace = join(root, "traces");
  const stale = join(trace, "older_ascend_pt", "ASCEND_PROFILER_OUTPUT");
  await mkdir(stale, { recursive: true });
  await writeFile(join(stale, "op_statistic.csv"), "OP Type,Count,Total Time(us)\nstale,1,999\n");
  const methods: string[] = [];
  await writeFile(join(trace, "stale.pt.trace.json"), "[]");
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/metrics") {
      if (request.headers.authorization) { response.writeHead(403).end(); return; }
      response.end("# TYPE fixture_gauge gauge\nfixture_gauge " + (methods.includes("load") ? 43 : 42) + "\n");
      return;
    }
    if (chunks.length || request.headers.authorization !== "Bearer fixture-key") { response.writeHead(400).end(); return; }
    methods.push(String(request.url));
    if (request.url === "/stop_profile") {
      for (const [rank, offset] of [["r0", 0], ["r1", 200]] as const) {
        const dir = join(trace, rank + "_ascend_pt", "ASCEND_PROFILER_OUTPUT");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "op_statistic.csv"), "OP Type,Count,Total Time(us)\nMatMul,2,20\n");
        await writeFile(join(dir, "api_statistic.csv"), "API Name,Count\nfixture-key,1\n");
        await writeFile(join(dir, "analysis.db"), Buffer.from([0, 1, 2, 3]));
        await writeFile(join(dir, "communication_matrix.json"), JSON.stringify({ step: { collective: {
          "allreduce-total@group": { "0-1": { "Transport Type": "HCCS", "Transit Size(MB)": 4, "Transit Time(ms)": 2, "Bandwidth(GB/s)": 2 } },
        } } }));
        await writeFile(join(trace, "new.pt.trace.json"), JSON.stringify({ key: "fixture-key" }));
        const span = (name: string, ts: number, dur: number, cat = "Kernel") => ({ name, ph: "X", cat, ts: ts + offset, dur });
        await writeFile(join(dir, "trace_view.json"), JSON.stringify([
          span("AI_CORE", 1, 10), span("AI_CORE", 5, 10), span("HCCL AllReduce", 10, 12),
          span("aclrtLaunchKernel", 1, 100, "CANN"),
        ]));
      }
    }
    response.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing address");
    const result = await captureAgentXProfile({ exclusive: true, provider: "vllm", preset: "full", endpoint: `http://127.0.0.1:${addr.port}/v1`, key: "fixture-key",
      nodeMetrics: { endpoint: `http://127.0.0.1:${addr.port}/metrics`, names: ["fixture_gauge"] },
      directory: trace, destination: join(root, "artifacts"), exportTimeoutSeconds: 5, signal: AbortSignal.timeout(20000) },
    async () => { methods.push("load"); return 1; }, async () => { methods.push("warmup"); });
    const rank = { operatorDeviceUs: 20, timeline: { computeUs: 14, communicationUs: 12, overlapUs: 5, exposedCommunicationUs: 7 } };
    expect(result.profile).toMatchObject({ status: "measured", exports: [rank, rank],
      nodeMetrics: { status: "measured", series: { fixture_gauge: { first: 42, last: 43 } } } });
    expect(result.profile).toMatchObject({ preset: "full", frontendTraces: ["trace/new.pt.trace.json"],
      categories: { communication: { status: "measured", observed: 2 }, links: { status: "measured" },
        hbmBandwidth: { status: "unavailable" }, cpu: { status: "unavailable" } } });
    const rankDir = join(root, "artifacts", "r0_ascend_pt", "ASCEND_PROFILER_OUTPUT");
    expect(await readFile(join(rankDir, "analysis.db"))).toEqual(Buffer.from([0, 1, 2, 3]));
    expect(await readFile(join(rankDir, "api_statistic.csv"), "utf8")).toContain("[REDACTED]");
    expect(await readFile(join(root, "artifacts", "new.pt.trace.json"), "utf8")).not.toContain("fixture-key");
    expect(methods).toEqual(["warmup", "/start_profile", "load", "/stop_profile"]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(!python)("global profiling refuses unowned operations and rechecks ownership before stopping", async () => {
  const directory = await mkdtemp(resolve(".scratch/control-"));
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? "");
    res.writeHead(200).end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("missing address");
    const options = { endpoint: `http://127.0.0.1:${addr.port}/v1`, key: "fixture", directory,
      destination: join(directory, "result"), exportTimeoutSeconds: 2, signal: AbortSignal.timeout(15000) };
    await expect(captureAgentXProfile(options, async () => 0)).rejects.toThrow(/exclusive/);
    const authorized = { ...options, exclusive: true };
    const lock = join(directory, ".arsi-profile.control");
    await expect(captureAgentXProfile(authorized, async () => {
      await expect(captureAgentXProfile(authorized, async () => 0)).rejects.toThrow(/EEXIST/);
      await writeFile(lock, "{}");
      return 1;
    })).rejects.toThrow(/unconfirmed/);
    expect(calls).toEqual(["/start_profile"]);
    expect(await readFile(lock, "utf8")).toBe("{}");
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
