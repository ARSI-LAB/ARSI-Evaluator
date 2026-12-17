import { driverContract, inferenceResult } from "arsi-evaluator";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { bootstrap, loadConfig, rebuildReport, runEngine, saveReport } from "arsi-evaluator";
import { expect, test, vi } from "vitest";
import { parseAisbenchSshConfig } from "../../config.js";
import { AisbenchSshDriver } from "../../driver.js";
import { AisbenchRemoteClient } from "../../ssh/client.js";

test("native data actions require only a load host, including action selected by environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "aisbench-action-"));
  const path = join(root, "experiment.yaml");
  try {
    for (const action of ["prepare", "validate", "run"]) {
      const load = { ssh: "fixture.invalid", tokenizer: "/model", aisbench: { version: "fixture", pythonExecutable: "/python" },
        data: { mmmuParquetDir: "/data/MMMU", outputDirectory: "/data/out" } };
      const target = action === "run" ? { service: { model: "fixture", base_url: "http://fixture.invalid/v1" }, load } : { load };
      const input = action === "prepare" ? { requests: 2, images: "single_1080p", textTokens: 32 } : { manifest: "/data/manifest.json" };
      await writeFile(path, JSON.stringify({ protocol: "infer-engine", benchmark: { name: "aisbench" }, evaluation: { target,
        workload: { type: "synthetic-multimodal", ...input, action: "${ACTION}" } } }));
      const config = await loadConfig(path, {}, { ACTION: action }, { allowMissingAuth: action === "run" });
      expect(config.experiment.benchmark.name).toBe("aisbench");
      expect(config.persisted).toHaveProperty("protocol", "infer-engine");
      if (action !== "run") {
        expect(config.experiment.services).toEqual({});
        expect(config.experiment.components.driver?.service).toBeUndefined();
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.for(["standard", "native", "configured"])("%s SSH measurements commit a complete trajectory and session", { timeout: 30000 }, async (scenario, ctx) => {
  if (scenario === "native") {
    const pythons = [process.env.PYTHON_BIN, "python3.13", "python3.12", "python3.11", "python3", "python"];
    const check = "import sys; sys.exit(not ((3, 11) <= sys.version_info[:2] <= (3, 13)))";
    ctx.skip(!pythons.some(bin => bin && spawnSync(bin, ["-c", check], { windowsHide: true }).status === 0),
      "The local service profiler requires Python 3.11-3.13");
  }
  const root = await mkdtemp(join(tmpdir(), "ais-evidence-"));
  const signal = new AbortController().signal;
  const sshConfig = { remote: { ssh: { host: "fixture.invalid", user: "bench" }, workRoot: "/jobs",
    aisbenchWorkPath: "/bench", aisbenchVersion: "fixture", pythonExecutable: "/python" }, tokenizerPath: "/model" };
  const experiment = join(root, "experiment.yaml");
  const networkConfigPath = join(root, "network.json");
  const service = { name: "fixture", endpoint: "http://fixture.invalid/v1", provider: null, api: null };
  const secret = "fixture-private-key";
  const controls: string[] = [];
  let trace: string;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + secret) { res.writeHead(403).end(); return; }
    if (req.method === "POST" && req.url === "/start_profile") {
      let body = "";
      for await (const chunk of req) body += chunk;
      trace = JSON.parse(body).output_dir;
    } else if (req.method === "POST" && req.url === "/stop_profile" && trace) {
      const rank = join(trace, "rank0/ASCEND_PROFILER_OUTPUT");
      await mkdir(rank, { recursive: true });
      await writeFile(join(rank, "op_statistic.csv"), "OP Type,Count,Total Time(us)\nMatMul,1,12\n");
    } else { res.writeHead(404).end(); return; }
    controls.push(req.url);
    res.writeHead(200).end();
  });
  try {
    if (scenario === "native") {
      await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test service address");
      service.endpoint = "http://127.0.0.1:" + address.port + "/v1";
    }
    await writeFile(networkConfigPath, "{}");
    await writeFile(experiment, JSON.stringify({
      protocol: "infer-engine",
      evaluation: { target: { service: { model: service.name, base_url: service.endpoint, engine: "sglang", traceDirectory: join(root, "traces") },
        load: { ssh: sshConfig.remote.ssh, tokenizer: "/model", aisbench: { version: "fixture", pythonExecutable: "/python", workRoot: "/jobs" } } },
      ...(scenario === "configured" ? { workload: { type: "native", remoteFile: "/native.py" } } :
        { workload: { type: "dataset", dataset: "textvqa_gen_base64", requests: 2 }, concurrency: scenario === "native" ? [1, 8] : [16] }),
        ...(scenario === "native" ? { collect: "all", profiling: { exclusive: true, exportTimeoutSeconds: 10 } } : {}),
      }, benchmark: { name: "aisbench", config: { engineMetrics: ["vllm:running"] } },
      output: { directory: join(root, "runs") },
    }));
    const config = await loadConfig(experiment, {}, {}, { networkConfigPath, allowMissingAuth: true });
    const components = await bootstrap(config, root);
    try {
      const driver = new AisbenchSshDriver(parseAisbenchSshConfig(sshConfig), { services: { default: { model: service,
        auth: { value: secret, reference: null } } }, serviceName: "default", configDirectory: root, resolvePath: path => join(root, path) });
      components.domain = new Map([["driver", { contract: driverContract.id, value: driver }]]);
      const invocations = vi.spyOn(driver, "runWorkload");
      components.executor = driver;
      vi.spyOn(AisbenchRemoteClient.prototype, "deploy").mockResolvedValue();
      const start = vi.spyOn(AisbenchRemoteClient.prototype, "call").mockResolvedValue({});
      const completed = { state: "completed", phase: "finished", exitCode: 0, offset: 0, log: "", heartbeat: null };
      vi.spyOn(AisbenchRemoteClient.prototype, "status")
        .mockResolvedValueOnce(scenario === "native" ? { ...completed, state: "missing", phase: secret, exitCode: null } : completed)
        .mockResolvedValue(completed);
      vi.spyOn(AisbenchRemoteClient.prototype, "download").mockImplementation(async (_job, _fingerprint, dir) => {
        const outputs = join(dir, "outputs", "run");
        const point = invocations.mock.calls.at(-1)?.[0].id.split("-").at(-1);
        const concurrency = point && /^c[0-9]+$/u.test(point) ? Number(point.slice(1)) : 4;
        const requests = basename(dir) === "warmup" ? 1 : basename(dir) === "profiling" ? concurrency : 2;
        if (basename(dir) === "performance") {
          await writeFile(join(dir, "engine-window.json"), JSON.stringify({
            status: "measured", missing: [], errors: [], series: [{ series: "vllm:running", before: 0, after: 1 }] }));
        }
        const group = { batch_size: concurrency, model_abbr: `vl-bs${concurrency}`, dataset_abbr: "textvqa" };
        const combos = [group];
        const target = join(outputs, "performances", group.model_abbr);
        await mkdir(target, { recursive: true });
        await writeFile(join(target, "textvqa.json"), JSON.stringify({ "Success Requests": { total: requests }, "Failed Requests": { total: "0" } }));
        await writeFile(join(outputs, "combos_manifest.json"), JSON.stringify({ combos }));
      });
      const allocate = vi.spyOn(components.store, "allocate");
      const snapshot = await runEngine({ components, config, signal });
      expect(snapshot.run.units.map(unit => unit.dimensions)).toEqual(scenario === "native" ? [1, 8] : scenario === "configured" ? [null] : [16]);
      const [record] = snapshot.records;
      expect(record).toMatchObject({ executionStatus: "completed", errors: [],
        collection: { groups: { "execution-trace": { status: "complete" }, "work-products": { status: "complete" } } } });
      if (scenario === "native") expect(inferenceResult(record)?.steps?.[0]?.measurement?.observations).toMatchObject({
        groups: [{ concurrency: 1, status: "measured" }],
      });
      expect(start).toHaveBeenCalledTimes(scenario === "native" ? 1 : 0);
      const paths = await allocate.mock.results[0]?.value;
      if (!paths) throw new Error("Missing attempt directory");
      const manifest = JSON.parse(await readFile(join(paths.root, "files.json"), "utf8"));
      expect(manifest.missing).toEqual([]);
      expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining(["performance/driver/session.jsonl", "performance/driver/trajectory.json"]));
      const session = await readFile(join(paths.root, "performance/driver/session.jsonl"), "utf8");
      expect(session).not.toContain(secret);
      const doc = JSON.parse(await readFile(join(paths.root, "performance/driver/trajectory.json"), "utf8"));
      expect(doc.extra.native_events).toEqual(session.trim().split("\n").map(line => JSON.parse(line)));
      expect(doc.steps.some((step: { extra?: { measurement?: unknown } }) => step.extra?.measurement)).toBe(true);
      const run = join(config.experiment.output.directory, snapshot.run.runId);
      expect(await readdir(run)).not.toContain("tasks");
      await saveReport(components.store, components.metrics, components.reporter, components.protocol.codec);
      const requests = join(run, "metrics/service/requests.json");
      const original = await readFile(requests, "utf8");
      const data = JSON.parse(original).data;
      expect(data.points.map((p: { status: string }) => p.status)).toEqual(scenario === "native" ? ["measured", "measured"] : ["measured"]);
      if (scenario === "configured") {
        expect(basename(dirname(dirname(paths.root)))).toBe("configured");
        expect(data.points[0]).toMatchObject({ concurrency: null, performance: { values: { groups: [{ concurrency: 4 }] } } });
      }
      if (scenario === "native") {
        expect(controls).toEqual(["/start_profile", "/stop_profile", "/start_profile", "/stop_profile"]);
        for (const c of [1, 8]) {
          const pointRoot = join(run, "measurements", "c" + c, "attempts");
          const point = join(pointRoot, (await readdir(pointRoot))[0]!);
          expect(await readdir(point)).toEqual(expect.arrayContaining(["allocation.json", "files.json", "result.json", "performance", "profiling"]));
          expect(await readdir(join(point, "performance"))).not.toContain("profiling");
          expect(await readFile(join(point, "profiling/trace/rank0/ASCEND_PROFILER_OUTPUT/op_statistic.csv"), "utf8")).toContain("MatMul");
        }
        for (const category of ["engine/engine", "execution/operators", "parallelism/timeline"])
          expect(JSON.parse(await readFile(join(run, "metrics", category + ".json"), "utf8")).data.points).toHaveLength(2);
      }
      await components.store.close();
      await rm(requests);
      await rebuildReport(run);
      expect(await readFile(requests, "utf8")).toBe(original);
      const states = session.trimEnd().split("\n").map(line => JSON.parse(line)).filter(entry => entry.operation === "status");
      expect(states.map(entry => entry.state)).toEqual(scenario === "native" ? ["missing", "completed"] : ["completed"]);
      expect(states.at(-1)).toMatchObject({ phase: "finished", exitCode: 0 });
    } finally { await components.dispose(); }
  } finally {
    if (server.listening) await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
