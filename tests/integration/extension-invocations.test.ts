import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { mergeJiuwenswarmModelConfig } from "../../src/runtimes/jiuwenswarm/prepare.js";
import { nativeCodeInstallation } from "../../src/runtimes/shared/native-code-runtime.js";
import { CustomSolver } from "../../src/domains/harness/solvers/custom.js";
import { parseCustomRuntime } from "../../src/runtimes/custom/runtime.js";
import { parseInvocation } from "../../src/runtimes/custom/protocol.js";

const signal = new AbortController().signal;

test("a single executable and ordinary projects both lack a locked dependency closure", async () => {
  const root = await mkdtemp(join(tmpdir(), "custom-bound-"));
  try {
    const script = join(root, "agent.mjs");
    await writeFile(script, "#!/usr/bin/env node\nconsole.log(1)");
    async function provenance(environmentName: string, runtime: unknown) {
      const config = {
        runtime: parseCustomRuntime(runtime),
        invocation: parseInvocation(undefined),
        resources: undefined,
      };
      const context = {
        environmentName,
        configDirectory: root,
      } as ConstructorParameters<typeof CustomSolver>[1];
      return new CustomSolver(config, context).provenance(signal);
    }
    const docker = await provenance("docker", { path: script });
    expect(docker.runtimeReproducibility).toBe("limited");
    await writeFile(script, "#!/usr/bin/env node\nconsole.log(2)");
    expect(
      (await provenance("docker", { path: script })).runtimeContent,
    ).not.toEqual(docker.runtimeContent);
    expect(
      (await provenance("local", { path: script })).runtimeReproducibility,
    ).toBe("limited");
    const project = {
      path: root,
      entry: { executable: "node", args: ["agent.mjs"] },
    };
    expect((await provenance("docker", project)).runtimeReproducibility).toBe(
      "limited",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode can find the installed ripgrep during a native skill call", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-skill-"));
  try {
    const installation = await nativeCodeInstallation("opencode", signal);
    for (const { source, target } of installation.files) {
      await mkdir(dirname(join(root, target)), { recursive: true });
      await copyFile(source, join(root, target));
    }
    const sdk = join(root, "plugin-sdk");
    await mkdir(join(sdk, "node_modules/@opencode-ai/plugin"), { recursive: true });
    await writeFile(join(sdk, "node_modules/@opencode-ai/plugin/package.json"), "{}");
    await writeFile(join(sdk, "node_modules", "receipt"), "prepared");
    const bin = join(
      sdk,
      "node_modules",
      "@vscode",
      "ripgrep-" + process.platform + "-" + process.arch,
      "bin",
    );
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, process.platform === "win32" ? "rg.exe" : "rg"),
      "",
    );
    await writeFile(
      join(root, "selected-cli.json"),
      JSON.stringify({ entry: "check.mjs" }),
    );
    await writeFile(
      join(root, "check.mjs"),
      `
      import { delimiter, join } from "node:path";
      import { readFileSync, writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      import assert from "node:assert/strict";
      assert.equal(process.env.PATH.split(delimiter)[0], ${JSON.stringify(bin)});
      const receipt = join(process.env.XDG_CONFIG_HOME, "opencode/node_modules/receipt");
      assert.equal(readFileSync(receipt, "utf8"), "prepared");
      writeFileSync(receipt, "updated");
      for await(const line of createInterface({input: process.stdin})) {
        const {id, method} = JSON.parse(line);
        if(method === "session/prompt") console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",
          params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}}));
        console.log(JSON.stringify({jsonrpc:"2.0",id,result:{sessionId:"probe",stopReason:"end_turn"}}));
      }
    `,
    );
    const result = spawnSync(
      process.execPath,
      [join(root, "launch.mjs"), join(root, "home")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        input: JSON.stringify({
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1",
          apiKey: "fixture",
          token: "local",
          prompt: "test",
          model: "test",
          pluginFiles: [
            {
              path: "plugins/demo/index.js",
              data: Buffer.from("export {}").toString("base64"),
            },
          ],
          toolPolicy: { webSearch: "disabled", webFetch: "disabled" },
        }),
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(join(sdk, "node_modules", "receipt"), "utf8")).toBe(
      "prepared",
    );
    expect(result.stdout).toContain('"finalText":"ok"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 12000);

test("the default DeepAgents graph adds namespaced MCP tools and respects the disabled policy", () => {
  const path = join(
    import.meta.dirname,
    "../../src/runtimes/deepagents/assets/default/agent.py",
  );
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-I",
      "-c",
      `
import asyncio, os, runpy, sys
from types import SimpleNamespace
calls = []
class Client:
    def __init__(self, servers, *, tool_name_prefix):
        calls.append((servers, tool_name_prefix))
    async def get_tools(self):
        return ["proof_verify_pair"]
sys.modules["langchain_mcp_adapters.client"] = SimpleNamespace(MultiServerMCPClient=Client)
sys.modules["deepagents"] = SimpleNamespace(create_deep_agent=lambda **opts: opts["tools"])
sys.modules["deepagents.backends"] = SimpleNamespace(FilesystemBackend=lambda **opts: object())
os.environ["EVALUATOR_DEEPAGENTS_DOCKER"] = "0"
sys.modules["langchain_openai"] = SimpleNamespace(ChatOpenAI=lambda **kwargs: object())
os.environ["AGENT_MODEL_NAME"] = "fixture"
build = runpy.run_path(sys.argv[1])["build_agent_for_run"]
server = {"name":"proof", "url":"http://localhost/mcp", "transport":"http"}
async def check():
    kwargs = dict(tools=["existing"], middleware=[], mcp_servers=[server])
    assert await build(**kwargs) == ["existing", "proof_verify_pair"]
    assert await build(**kwargs, policy={"mcp":"disabled"}) == ["existing"]
    assert calls == [({"proof":{"transport":"http","url":"http://localhost/mcp"}},True)]
asyncio.run(check())
  `,
      path,
    ],
    { encoding: "utf8", timeout: 5000, windowsHide: true },
  );
  expect(result.status, result.stderr).toBe(0);
});

test("the JiuwenSwarm example installs its native skill reader and keeps configured rails", async () => {
  const home = await mkdtemp(join(tmpdir(), "jiuwenswarm-example-"));
  try {
    const resources = join(import.meta.dirname, "../fixtures/harness-resources/jiuwenswarm");
    const command = join(import.meta.dirname, "../../src/runtimes/jiuwenswarm/assets/install.mjs");
    const result = spawnSync(process.execPath, [command, resources, home], {
      encoding: "utf8", timeout: 5000, windowsHide: true, env: { ...process.env, AGENT_MODEL_NAME: "fixture" },
    });
    expect(result.status, result.stderr).toBe(0);
    const installed = parse(await readFile(join(home, "config/config.yaml"), "utf8"));
    expect(installed.modes.code.rails.filter((name: string) => name === "SkillUseRail")).toHaveLength(1);
    expect(await readFile(join(home, "agent/workspace/skills/office-toolchain/SKILL.md"), "utf8")).toEqual(
      await readFile(join(resources, "packages/office-tools/skills/office-toolchain/SKILL.md"), "utf8"),
    );
    installed.modes.code.rails.unshift("ContextEngineeringRail");
    const merged = parse(mergeJiuwenswarmModelConfig(stringify(installed)));
    expect(merged.modes.code.rails).toEqual(installed.modes.code.rails);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("JiuwenSwarm registers only declared plugin skills and rejects escapes and collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "swarm-skill-"));
  const home = join(root, "home");
  const resources = join(root, "resources");
  const plugin = join(resources, "packages/audit");
  const library = join(home, "agent/workspace/skills");
  const command = join(
    import.meta.dirname,
    "../../src/runtimes/jiuwenswarm/assets/install.mjs",
  );
  async function install(dir: string) {
    await writeFile(
      join(plugin, "manifest.json"),
      JSON.stringify({
        id: "audit",
        name: "audit",
        package_type: "plugin",
        version: "1.0.0",
        skills: [{ dir }],
      }),
    );
    return spawnSync(
      process.execPath,
      [command, resources, home],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, AGENT_MODEL_NAME: "fixture" },
      },
    );
  }
  try {
    for (const name of ["probe", "hidden"]) {
      await mkdir(join(plugin, "skills", name), { recursive: true });
      await writeFile(
        join(plugin, "skills", name, "SKILL.md"),
        "First code " + name,
      );
    }
    const result = await install("./skills/probe");
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(join(library, "probe/SKILL.md"), "utf8")).toBe(
      "First code probe",
    );
    await expect(
      readFile(join(library, "hidden/SKILL.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const state = JSON.parse(
      await readFile(join(library, "skills_state.json"), "utf8"),
    );
    expect(
      state.installed_plugins.map((s: { name: string }) => s.name),
    ).toEqual(["probe"]);
    expect((await install("../out")).stderr).toContain("plugin-local");
    await mkdir(join(resources, "skills/probe"), { recursive: true });
    await writeFile(join(resources, "skills/probe/SKILL.md"), "Other code");
    expect((await install("./skills/probe")).stderr).toContain(
      "Duplicate JiuwenSwarm skill",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
