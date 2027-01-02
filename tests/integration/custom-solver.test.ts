import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { readAtif } from "../../src/core/artifacts/read-atif.js";
import { resultDirectory } from "../../src/core/artifacts/artifacts.js";
import { PINNED_NODE_IMAGE } from "../../src/infrastructure/containers/runtime-contract.js";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { Evaluator, lockHarnessRuntime, solverArgumentKind } from "../../src/index.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";
import { nativeRuntimeInput } from "../../src/runtimes/shared/native-solver-source.js";
import { adapter as trae } from "../../src/runtimes/trae/adapter.js";
import { NetworkRuntime } from "../../src/infrastructure/network/runtime.js";
import { customInput, parseCustomRuntime } from "../../src/runtimes/custom/runtime.js";
import { consume, parseInvocation } from "../../src/runtimes/custom/protocol.js";

const signal = new AbortController().signal;

test("native and custom builds preserve a cwd-relative launcher and literal arguments", () => {
  const build = [{ executable: "./build.sh", args: ["/v1"], cwd: "backend" }];
  const runtime = { path: ".", build, entry: { executable: "node", args: ["app.js", "/v1"] } };
  expect(parseRuntimeSource(runtime, true)).toEqual(runtime);
  expect(parseCustomRuntime(runtime)).toEqual(runtime);
  expect(solverArgumentKind("entry", "node", 0)).toBe("project-script");
  expect(solverArgumentKind("entry", "node", 1)).toBe("literal");
  expect(solverArgumentKind("build", "node", 0)).toBe("literal");
  expect(solverArgumentKind("invocation", undefined, 0)).toBe("literal");
  expect(() => parseCustomRuntime({ ...runtime, build: [{ executable: "./../build.sh" }] })).toThrow();
});

test.skipIf(process.platform === "win32" || process.env.EVALUATOR_COMPOSE_DOCKER_TESTS !== "1")(
  "YAML modelEnv delivers the API key and JSON task without exposing the key to docker argv",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "custom-key-"));
    const marker = randomUUID();
    const configPath = join(root, "experiment.yaml");
    try {
      const dockerExecutable = join(root, "observe-docker");
      await writeFile(dockerExecutable, [
        "#!/bin/sh",
        'case "$*" in *' + marker + '*) echo leaked >> "$0.audit" ;; esac',
        'case "$*" in *run-private*) echo framed >> "$0.audit" ;; esac',
        'exec docker "$@"',
      ].join("\n"), { mode: 0o700 });
      await writeFile(join(root, "gpqa.csv"),
        "Question,Correct Answer,Incorrect Answer 1,Incorrect Answer 2,Incorrect Answer 3\n6 times 7,42,36,40,49\n");
      await writeFile(join(root, "cli"), [
        "#!/bin/sh",
        'expected=' + createHash("sha256").update(marker).digest("hex"),
        'actual=$(printf "%s" "$MODEL_API_KEY" | sha256sum)',
        '[ "${actual%% *}" = "$expected" ] && [ "$MODEL_NAME" = "fixture" ] || exit 2',
        'read -r line && echo "$line" | grep -q "test:0" || exit 3',
        'printf "OK\\n"',
      ].join("\n") + "\n", { mode: 0o700 });
      await writeFile(configPath, JSON.stringify({
        services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${TEST_MODEL_KEY}" } },
        benchmark: { name: "gpqa", config: { localPath: "./gpqa.csv" } },
        environment: { name: "docker", config: { image: PINNED_NODE_IMAGE, dockerExecutable } },
        evaluation: { solver: { name: "custom", config: {
          runtime: { path: "./cli" }, invocation: { input: "json", modelEnv: true },
        } } },
        output: { directory: "./results" },
      }));
      const run = await new Evaluator().run({ configPath, env: { TEST_MODEL_KEY: marker }, signal: AbortSignal.timeout(240_000) });
      if (run.kind !== "local") throw new Error("Expected a local run");
      expect(run.snapshot.records).toMatchObject([{ executionStatus: "completed" }]);
      expect(JSON.stringify(run.snapshot)).not.toContain(marker);
      expect((await readFile(dockerExecutable + ".audit", "utf8")).trim()).toBe("framed");
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 250_000,
);

test("custom project builds in the installation, receives JSON and skills and emits an independent answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "custom-build-"));
  try {
    const project = join(root, "project");
    await mkdir(project);
    await mkdir(join(root, "resources/skills/count"), { recursive: true });
    await writeFile(
      join(root, "resources/skills/count/SKILL.md"),
      "---\nname: count\ndescription: Use arithmetic.\n---\nCompute the product.\n",
    );
    await writeFile(join(project, "build.cjs"), 'require("node:fs").copyFileSync("source.mjs","agent.mjs")');
    await mkdir(join(project, "backend"));
    await writeFile(join(project, "backend/build.sh"), "#!/bin/sh\ncd .. && node build.cjs\n", { mode: 0o755 });
    await writeFile(
      join(project, "source.mjs"),
      String.raw`
      import fs from "node:fs";
      const task = JSON.parse(fs.readFileSync(0, "utf8"));
      if(JSON.parse(fs.readFileSync(process.env.ARSI_NATIVE_CONFIG)).operation!=="multiply")process.exit(4);
      if(fs.readFileSync(process.env.ARSI_PLUGINS_DIR+"/helper/rule.txt","utf8")!=="multiply")process.exit(5);
      if(fs.readFileSync(process.env.ARSI_SKILLS_DIR+"/count/references/notes.txt","utf8")!=="product")process.exit(6);
      if(JSON.parse(process.env.ARSI_MCP_SERVERS)[0].command!=="node")process.exit(7);
      if (process.env.MODEL_API_KEY || task.id !== "test:0") process.exit(2);
      if (!fs.readFileSync(process.env.ARSI_SKILLS_DIR+"/count/SKILL.md","utf8").includes("product")) process.exit(3);
      const option = /([ABCD])\)\s*42\b/.exec(task.prompt)[1];
      const counts = { inputTokens: 120, outputTokens: 30, cacheReadTokens: 90, cacheWriteTokens: 0,
        reasoningTokens: 20, costUsd: 0.012 };
      console.log(JSON.stringify({ finalText: "Answer: "+option,
        usage: { ...counts, modelUsage: { custom: { ...counts, totalTokens: 150 } } } }));
    `,
    );
    const configPath = join(root, "experiment.yaml");
    await writeFile(
      join(root, "gpqa.csv"),
      "Question,Correct Answer,Incorrect Answer 1,Incorrect Answer 2,Incorrect Answer 3\n6 times 7,42,36,40,49\n",
    );
    await mkdir(join(root, "helper"));
    await writeFile(join(root, "helper/rule.txt"), "multiply");
    await mkdir(join(root, "resources/skills/count/references"));
    await writeFile(join(root, "resources/skills/count/references/notes.txt"), "product");
    await writeFile(join(root, "config.json"), '{"operation":"multiply"}');
    const config = {
      runtime: {
        path: "./project",
        build: process.platform === "win32" ? [{ executable: "node", args: ["build.cjs"] }]
          : [{ executable: "./build.sh", cwd: "backend" }],
        entry: { executable: "node", args: ["agent.mjs"] },
      },
      invocation: { input: "json", output: "json" },
      resources: {
        skills: ["./resources/skills/count"],
        plugins: ["./helper"],
        nativeConfig: "./config.json",
        mcpServers: [{ name: "service", transport: "stdio", command: "node", args: ["service.mjs"] }],
      },
    };
    await writeFile(
      configPath,
      JSON.stringify({
        benchmark: { name: "gpqa", config: { localPath: "./gpqa.csv" } },
        evaluation: { solver: { name: "custom", config } },
        environment: "local",
        output: { directory: "./results" },
      }),
    );
    const result = await new Evaluator().run({ configPath, env: {}, signal: AbortSignal.timeout(90_000) });
    if (result.kind !== "local") throw new Error("Expected a local run");
    expect(result.snapshot.records).toMatchObject([
      {
        executionStatus: "completed",
        assessment: { score: 1 },
        accounting: { complete: true, observations: expect.arrayContaining([
          expect.objectContaining({ id: "totalTokens", value: 150 }),
        ]) },
        collection: { groups: { "execution-trace": { status: "complete" } } },
      },
    ]);
    const record = result.snapshot.records[0];
    if (!record?.trajectory) throw new Error("Missing Custom trajectory");
    const { key } = record;
    const attempt = join(result.runDirectory, resultDirectory(result.snapshot.run, key));
    const doc = await readAtif(attempt, key, record.trajectory);
    expect(doc?.final_metrics.extra?.total_tokens).toBe(150);
    expect(doc?.steps.every(step => !step.metrics)).toBe(true);
    const tokens = JSON.parse(await readFile(join(result.runDirectory, "metrics/efficiency/tokens.json"), "utf8")).data;
    expect(tokens).toMatchObject({ cacheReadTokens: { total: 90 }, cacheWriteTokens: { total: 0 },
      reasoningTokens: { total: 20 }, uncachedInputTokens: 30, cacheHitRate: 0.75, costUsd: { total: 0.012 },
      modelUsage: { custom: { totalTokens: 150 } }, tokenAccountingCompleteness: 1 });
    const report = await readFile(join(result.runDirectory, "report.md"), "utf8");
    expect(report).toContain("| Cache Hit Rate | 75.00% | 75.00% |");
    expect(report).toContain("| custom | 150 | 150 |");
    await expect(readFile(join(project, "agent.mjs"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 100_000);

test.skipIf(process.platform === "win32")(
  "single executable excludes siblings and receives the prompt as a single literal argument",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "custom-args-"));
    try {
      const path = join(root, "cli");
      await writeFile(
        path,
        '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = --task ] || exit 2\nprintf \'%s\' "$2" | sed -n \'s/^\\([ABCD]\\)) *42.*/Answer: \\1/p\'\n',
      );
      await chmod(path, 0o755);
      await writeFile(join(root, "auth.json"), "private");
      const input = await customInput(parseCustomRuntime({ path }), root, signal);
      expect(input.files.map((file) => file.target)).toEqual(["runtime/cli"]);
      const configPath = join(root, "experiment.yaml");
      await writeFile(
        join(root, "gpqa.csv"),
        "Question,Correct Answer,Incorrect Answer 1,Incorrect Answer 2,Incorrect Answer 3\n6 times 7 $(false),42,36,40,49\n",
      );
      await writeFile(
        configPath,
        JSON.stringify({
          benchmark: { name: "gpqa", config: { localPath: "./gpqa.csv" } },
          environment: "local",
          evaluation: {
            solver: {
              name: "custom",
              config: { runtime: { path: "./cli" }, invocation: { args: ["--task", "{task}"] } },
            },
          },
          output: { directory: "./results" },
        }),
      );
      const run = await new Evaluator().run({ configPath, env: {}, signal: AbortSignal.timeout(90_000) });
      if (run.kind !== "local") throw new Error("Expected a local run");
      expect(run.snapshot.records).toMatchObject([{ executionStatus: "completed", assessment: { score: 1 } }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  100_000,
);

test("custom runtime rejects ambiguous invocation, traversal and commands without an entry", () => {
  expect(() => parseCustomRuntime({ path: ".", version: "latest" })).toThrow();
  expect(() => parseCustomRuntime({ path: ".", entry: { executable: "node", args: ["../run.js"] } })).toThrow();
  expect(() => parseCustomRuntime({ path: ".", build: [{ executable: "make" }] })).toThrow();
  expect(() => parseInvocation({ input: "args" })).toThrow();
  expect(() => parseInvocation({ input: "stdin", args: ["{task}"] })).toThrow();
  expect(() => parseInvocation({ args: ["{task}", "{task}"] })).toThrow();
});

test.each([
  ["not json", "json", 0],
  ["{}", "json", 0],
  ["", "stdout", 0],
  ["sensitive-value", "stdout", 0],
  ["answer", "stdout", 1],
  ["big", "stdout", 0],
] as const)("invalid custom output %s fails without leaking streams", async (text, format, code) => {
  const stop = vi.fn(async () => {});
  async function* bytes(data: string) {
    yield data === "big" ? Buffer.alloc(4194305) : Buffer.from(data);
  }
  const handle = {
    stdout: bytes(text),
    stderr: bytes("sensitive-value"),
    done: Promise.resolve({ code, signal: null }),
    stop,
  };
  await expect(consume(handle, format, signal, "sensitive-value")).rejects.toThrow(/Custom|Expected/);
  expect(stop).toHaveBeenCalled();
});

test("the runtime selector uses the configured npm registry and resolves a concrete version", async () => {
  const root = await mkdtemp(join(tmpdir(), "select-runtime-"));
  const networkConfigPath = join(root, "network.yaml");
  const fetch = vi
    .spyOn(NetworkRuntime.prototype, "fetch")
    .mockImplementation(async () => Response.json({ name: "@openai/codex", version: "0.171.0" }));
  try {
    await writeFile(networkConfigPath, "sources:\n  npm:\n    registry: https://registry.invalid\n");
    const target = { directory: root, destination: root, signal, networkConfigPath };
    const config = { runtime: { version: "latest" } };
    const lock = await lockHarnessRuntime({ ...target, solver: { name: "codex", config } });
    expect(lock.config).toEqual({ version: "0.171.0" });
    expect(fetch.mock.calls[0]?.[0]).toBe("https://registry.invalid/@openai%2fcodex/latest");
    await expect(lockHarnessRuntime({ ...target, solver: { name: "custom", config } })).rejects.toThrow(/runtime.path/);
  } finally {
    fetch.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("a resolved binary release can be submitted again without silently upgrading", async () => {
  const release = trae.release;
  if (!release) throw new Error("Missing TRAE release channel");
  const artifact = { size: 1, sha256: "a".repeat(64) };
  const resolve = vi.spyOn(release, "resolve").mockResolvedValue({
    version: "9.0.0",
    releaseLock: {
      version: "9.0.0",
      checksums: { "traex-linux-x86_64.tar.gz": artifact, "traex-windows-x86_64.zip": artifact },
    },
  });
  try {
    const input = await nativeRuntimeInput("trae", { version: "9.0.0" }, ".", signal);
    try {
      expect(resolve).toHaveBeenCalledWith(signal, undefined, "9.0.0");
      expect(input?.files.map((file) => file.target)).toContain("runtime/release-lock.json");
    } finally {
      await input?.dispose?.();
    }
    await expect(nativeRuntimeInput("trae", { version: "8.0.0" }, ".", signal)).rejects.toThrow(/no verified release/);
  } finally {
    resolve.mockRestore();
  }
});
