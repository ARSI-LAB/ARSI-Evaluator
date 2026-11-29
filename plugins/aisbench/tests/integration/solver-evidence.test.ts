import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { glob, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

test.each(["standard", "native"])("%s SSH measurements commit a complete trajectory and session", async scenario => {
  const root = await mkdtemp(join(tmpdir(), "ais-evidence-"));
  const sshConfig = { remote: { ssh: { host: "fixture.invalid", user: "bench" }, workRoot: "/jobs",
    aisbenchWorkPath: "/bench", aisbenchVersion: "fixture", pythonExecutable: "/python" }, tokenizerPath: "/model" };
  const experiment = join(root, "experiment.yaml");
  const networkConfigPath = join(root, "network.json");
  const service = { name: "fixture", endpoint: "http://fixture.invalid/v1", provider: null, api: null };
  const secret = "fixture-private-key";
  try {
    await writeFile(networkConfigPath, "{}");
    await writeFile(experiment, JSON.stringify({
      workflow: "benchmark.evaluate", with: {
        services: { default: { model: service.name, base_url: service.endpoint, apiKeyEnv: "AISBENCH_OFFLINE_KEY" } },
      benchmark: { name: "aisbench", scenario, solver: { config: sshConfig },
        config: scenario === "native" ? { backend: "vllm_api_general_chat", datasets: ["textvqa_gen_base64"], concurrency: [1, 8] } : { workload: { dataCount: 4 } } } },
      output: { directory: join(root, "runs") },
    }));
    const marker = join(root, "started");
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", new URL("./no-external.mjs", import.meta.url).href,
      "--input-type=module", "-e", `import { runWorkflow } from "arsi-evaluator";
        const run = await runWorkflow({ configPath: process.argv[1] });
        if (run.record.status !== "completed") throw new Error(JSON.stringify(run.record.steps));
        console.log(JSON.stringify(run.directory));`, experiment],
      { cwd: import.meta.dirname, env: { ...process.env, EVALUATOR_NETWORK_CONFIG: networkConfigPath, EVALUATOR_RUN_INDEX_DIR: join(root, "index"),
        AISBENCH_TEST_SSH: scenario, AISBENCH_TEST_START: marker, AISBENCH_OFFLINE_KEY: secret } });
    const directory: string = JSON.parse(stdout);
    const results: string[] = [];
    for await (const file of glob("benchmark-evidence/**/attempts/*/result.json", { cwd: directory })) results.push(file);
    expect(results).toHaveLength(1);
    const resultFile = join(directory, results[0]!);
    const record = JSON.parse(await readFile(resultFile, "utf8"));
    expect(record).toMatchObject({ executionStatus: "completed", errors: [], trajectory: "agent/trajectory.jsonl",
      collection: { trajectory: "complete", artifacts: "complete" } });
    if (scenario === "native") expect(record?.solve?.observations).toMatchObject({
      groups: [{ concurrency: 1, status: "measured" }, { concurrency: 8, status: "measured" }],
    });
    expect(existsSync(marker)).toBe(scenario === "native");
    const manifest = JSON.parse(await readFile(join(dirname(resultFile), "files.json"), "utf8"));
    expect(manifest.missing).toEqual([]);
    expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining(["agent/session.jsonl", "agent/trajectory.jsonl"]));
    const session = await readFile(join(dirname(resultFile), "agent", "session.jsonl"), "utf8");
    expect(session).not.toContain(secret);
    const states = session.trimEnd().split("\n").map(line => JSON.parse(line)).filter(entry => entry.operation === "status");
    expect(states.map(entry => entry.state)).toEqual(scenario === "native" ? ["missing", "completed"] : ["completed"]);
    expect(states.at(-1)).toMatchObject({ phase: "finished", exitCode: 0 });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);
