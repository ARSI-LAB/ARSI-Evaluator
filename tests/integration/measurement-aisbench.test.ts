import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";
import { initializeWorkflow, runWorkflow } from "../../src/application/workflow.js";

test.skipIf(process.platform === "win32")("AISBench patch downloads identical CSV evidence through editable and Benchmark workflows", async () => {
  const root = await mkdtemp(join(tmpdir(), "aisbench-measure-"));
  const patchPath = resolve("plugins/aisbench/cordis.patch.yaml"), configPath = join(root, "load.yaml");
  try {
    await writeFile(join(root, "ssh"), `#!/usr/bin/env node
(async () => {
 let body = ""; for await (const part of process.stdin) body += part;
 const req = JSON.parse(body), csv = Buffer.from("total_req,qps,new_counter\\n160,3.4,9\\n");
 let data = {};
 if (req.action === "status") data = {state:"completed",phase:"done",exitCode:0,log:"",offset:0};
 if (req.action === "manifest") data = {files:[{path:"aisbench_result.csv",size:csv.length,sha256:require("node:crypto").createHash("sha256").update(csv).digest("hex")}]};
 if (req.action === "read") data = {data:csv.subarray(req.offset,req.offset+req.length).toString("base64"),nextOffset:req.offset+req.length};
 console.log(JSON.stringify({schemaVersion:1,...data}));
})();\n`, { mode: 0o755 });
    vi.stubEnv("PATH", root + delimiter + process.env.PATH);
    await initializeWorkflow("aisbench.loadtest", configPath, { patchPath });
    const config = parse(await readFile(configPath, "utf8")), measure = config.workflow.steps[0];
    const env = { MODEL_API_KEY: "fixture-only" };
    const result = await runWorkflow({ configPath, patchPath, env });
    expect(result.record.status, JSON.stringify(result.record.steps)).toBe("completed");
    const file = result.record.artifacts.find(item => item.protocol === "arsi.collection-jsonl/v1")!;
    const point = JSON.parse(await readFile(join(result.directory, file.path), "utf8"));
    expect(point.values).toEqual({ total_req: "160", qps: "3.4", new_counter: "9" });
    const csv = await readFile(join(result.directory, point.artifacts["aisbench/aisbench_result.csv"].path), "utf8");
    const native = join(root, "benchmark.yaml");
    await writeFile(native, stringify({ workflow: "benchmark.evaluate", output: { directory: "./native" },
      with: { services: { default: { model: "your-model", base_url: "http://127.0.0.1:8000/v1", apiKeyEnv: "MODEL_API_KEY" } },
        benchmark: { name: "aisbench", config: { workload: measure.inputs.workload.value }, solver: { name: "aisbench-ssh", config: measure.config } } } }));
    const previous = await runWorkflow({ configPath: native, patchPath, env });
    expect(previous.record.status, JSON.stringify(previous.record.errors)).toBe("completed");
    const { glob } = await import("node:fs/promises");
    const copies: string[] = [];
    for await (const copy of glob("**/aisbench_result.csv", { cwd: previous.directory })) copies.push(copy);
    expect(copies.length).toBeGreaterThan(0);
    expect(await readFile(join(previous.directory, copies[0]!), "utf8")).toBe(csv);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
}, 60000);
