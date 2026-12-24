import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { prepareLocalRuntime } from "../../src/infrastructure/runtime-installation/install.js";
import { createNativeRuntimeProvider } from "../../src/runtimes/shared/native-solver-source.js";
import { nativeCodeInstallation } from "../../src/runtimes/shared/native-code-runtime.js";
import { nativeCodeModel } from "../fixtures/native-code-model.js";

// Opt in with an existing OpenCode binary and a populated local npm cache.
const binary = process.env.EVALUATOR_OPENCODE_TEST_CLI;
test.skipIf(!binary)("OpenCode runtime.path invokes a skill and an SDK plugin without a registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-extensions-"));
  const signal = AbortSignal.timeout(100_000);
  const path = join(root, process.platform === "win32" ? "opencode.exe" : "opencode");
  const provider = createNativeRuntimeProvider("opencode", { path }, {
    configDirectory: root, environmentName: "local", services: {}, resolvePath: p => join(root, p),
  }, {});
  const mock = await nativeCodeModel("extensions");
  try {
    await copyFile(binary!, path);
    const installation = await provider.runtimeInstallation(signal);
    for (const step of installation.commands)
      if (step.executable === "npm") step.env = { ...step.env, npm_config_offline: "true" };
    const runtime = await prepareLocalRuntime(installation, join(root, "cache"), signal);
    const workspace = join(root, "task");
    await mkdir(workspace);
    const run = promisify(execFile)(process.execPath, [join(runtime.root, "launch.mjs"), join(root, "home")], {
      cwd: workspace, signal, windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
        npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:1", BUN_CONFIG_REGISTRY: "http://127.0.0.1:1" },
    });
    run.child.stdin!.end(JSON.stringify({
      api: "openai-completions", baseUrl: mock.endpoint, apiKey: "fixture", token: "fixture-token",
      model: "fixture-model", prompt: "Check the units and report the outcome.", maxTurns: 6,
      toolPolicy: { webSearch: "disabled", webFetch: "disabled", mcp: "disabled" },
      solverSkills: [{ name: "check-units", text: "---\nname: check-units\ndescription: Check measurements\n---\nSKILL_EXECUTED" }],
      pluginFiles: [{ path: "plugins/check/index.js", data: Buffer.from([
        'import { tool } from "@opencode-ai/plugin";',
        'export const Check = async () => ({ tool: { reviewprobe: tool({',
        'description: "Test probe", args: {}, async execute() { return "PLUGIN_EXECUTED"; }',
        '}) } });',
      ].join("\n")).toString("base64") }],
    }));
    const { stdout } = await run;
    expect(mock.requests.some(request => request.tools?.some(tool => tool.function?.name === "reviewprobe"))).toBe(true);
    const history = mock.requests.flatMap(request => request.messages ?? [])
      .filter(message => typeof message === "object" && message !== null && "role" in message && message.role === "tool");
    expect(JSON.stringify(history)).toContain("SKILL_EXECUTED");
    expect(JSON.stringify(history)).toContain("PLUGIN_EXECUTED");
    expect(stdout).toContain("The answer is 42.");
  } finally {
    await mock.close();
    await provider.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 120_000);

test("OpenCode uses the same wrapper and fixed arguments for debug config and ACP", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-wrapper-"));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const installation = await nativeCodeInstallation("opencode", new AbortController().signal);
  for (const file of installation.launcherFiles ?? []) {
    const target = join(root, file.target);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file.source, target);
  }
  await writeFile(join(root, "selected-cli.json"), JSON.stringify({ entry: "wrapper.cjs", args: ["fixed"] }));
  await writeFile(join(root, "wrapper.cjs"), [
    'const [fixed, ...args] = process.argv.slice(2); if (fixed !== "fixed") process.exit(2);',
    'require("node:fs").appendFileSync("calls", args.join(" ") + "\\n");',
    'if (args[0] === "debug") console.log(JSON.stringify({mcp:{probe:{}}}));',
    'else require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
    'const {id,method}=JSON.parse(line);',
    'if (method === "session/prompt") console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",',
    'params:{sessionId:"one",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}}));',
    'console.log(JSON.stringify({jsonrpc:"2.0",id,result:{sessionId:"one",stopReason:"end_turn"}}));',
    '});',
  ].join("\n"));
  const run = promisify(execFile)(process.execPath, [join(root, "launch.mjs"), join(root, "home")], { cwd: root, timeout: 15000 });
  run.child.stdin!.end(JSON.stringify({ api: "openai-completions", baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture", token: "fixture", model: "fixture", prompt: "test",
    toolPolicy: { tools: "none", webSearch: "disabled", webFetch: "disabled" } }));
  expect((await run).stdout).toContain("answer");
  expect(await readFile(join(root, "calls"), "utf8")).toBe("debug config\nacp\n");
}, 20_000);
