import { launchCodeCli, acpRun } from "./runtimes/shared/assets/native-code-launch.mjs";
import { existsSync } from "node:fs";
import { cp, rename } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

await launchCodeCli({
  entry: "node_modules/opencode-ai/bin/opencode.exe", native: true, enforceMaxTurns: true,
  async configure({ plugins, solverSkills, skillsDirectories, executable, prefix = [], servers, endpoint, env, api, model, token, maxTokens, contextWindow, reasoningEffort, maxTurns, supportsImages, supportsPdf, toolPolicy }) {
    // OpenCode otherwise installs its plugin SDK on every fresh HOME. Give each
    // attempt a private copy so the CLI cannot mutate the shared installation.
    const sdk = join(import.meta.dirname, "plugin-sdk");
    if (plugins.length) {
      if (!existsSync(join(sdk, "node_modules/@opencode-ai/plugin/package.json")))
        throw Error("OpenCode plugin SDK missing, prepare the runtime again");
      const config = join(env.XDG_CONFIG_HOME, "opencode");
      await cp(sdk, config, { recursive: true, verbatimSymlinks: true });
      // A file: plugin resolves imports relative to its own module, not the CLI.
      // Keep the entry below the private SDK, outside auto-discovery directories.
      await rename(join(env.HOME, "solver-plugins"), join(config, "solver-plugins"));
      for (const plugin of plugins) plugin.dir = join(config, "solver-plugins", plugin.id);
    }
    // The native skill tool lists files with rg. Avoid a download during the first call.
    const rgBin = join(sdk, "node_modules", "@vscode",
      `ripgrep-${process.platform}-${process.arch}`, "bin");
    if (existsSync(join(rgBin, process.platform === "win32" ? "rg.exe" : "rg"))) {
      env.PATH = [rgBin, env.PATH].filter(Boolean).join(delimiter);
    } else if (toolPolicy.skills !== "disabled" && (solverSkills?.length || skillsDirectories?.length)) {
      throw Error("OpenCode skill support requires the prepared ripgrep executable");
    }
    const permission = toolPolicy.tools === "none" ? { "*": "deny" } : { "*": "allow",
      ...(toolPolicy.subagent === "disabled" ? { task: "deny" } : {}),
      ...(toolPolicy.skills === "disabled" ? { skill: "deny" } : {}),
      ...(toolPolicy.webSearch === "disabled" ? { websearch: "deny", search: "deny" } : {}),
      ...(toolPolicy.webFetch === "disabled" ? { webfetch: "deny", fetch: "deny" } : {}) };
    const npm = api === "anthropic-messages" ? "@ai-sdk/anthropic" : api === "openai-responses" ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible";
    const variant = api === "anthropic-messages" ? { effort: reasoningEffort, thinking: { type: "adaptive" } }
      : { reasoningEffort };
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: `evaluator/${model}`, small_model: `evaluator/${model}`,
      ...(plugins.length ? {plugin: plugins.map(({dir})=>{
        const entry=["index.js","index.ts","index.mjs"].find(f=>existsSync(join(dir,f)));
        return pathToFileURL(entry?join(dir,entry):dir).href;
      })}:{}),
      provider: { evaluator: { npm, options: { apiKey: token, baseURL: endpoint }, models: { [model]: {
        id: model, name: model, attachment: Boolean(supportsImages || supportsPdf), tool_call: true,
        ...(reasoningEffort === undefined ? {} : { variants: { [reasoningEffort]: variant } }),
        ...(maxTokens === undefined && contextWindow === undefined ? {} : { limit: { context: contextWindow ?? 200000, output: maxTokens ?? 32000 } }),
        modalities: { input: ["text", ...(supportsImages ? ["image"] : []), ...(supportsPdf ? ["pdf"] : [])], output: ["text"] },
      } } } },
      agent: { title: { disable: true }, build: { permission, ...(maxTurns === undefined ? {} : { steps: maxTurns }) } },
      permission, share: "disabled", autoupdate: false, snapshot: false,
    });
    if (toolPolicy.mcp === "disabled") env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    env.OPENCODE_DISABLE_MODELS_FETCH = "1";
    env.OPENCODE_DISABLE_AUTOUPDATE = "1";
    env.OPENCODE_WEBSEARCH_PROVIDER = "exa";
    if (toolPolicy.tools !== "none" && toolPolicy.webSearch !== "disabled") env.OPENCODE_ENABLE_EXA = "1";
    const prefixes = [];
    if (toolPolicy.tools === "none" && toolPolicy.mcp !== "disabled") {
      // OpenCode uses <server>_<tool> for MCP. Use its merged configuration
      // to include project servers as well as those passed by ACP session/new.
      const config = spawnSync(executable, [...prefix, "debug", "config"], { encoding: "utf8", env, windowsHide: true });
      if (config.status !== 0) throw Error("OpenCode could not resolve the configured MCP servers");
      const names = new Set([...Object.keys(JSON.parse(config.stdout).mcp ?? {}), ...servers.map(server => server.name)]);
      for (const name of names) {
        const prefix = name.replace(/[^a-zA-Z0-9_-]/gu, "_") + "_";
        prefixes.push(prefix);
        permission[prefix + "*"] = "allow";
      }
      // An MCP server named "apply" must not enable the built-in apply_patch.
      permission.apply_patch = "deny";
      const settings = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
      settings.permission = settings.agent.build.permission = permission;
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(settings);
    }
    return { args: ["acp"], modeId: "build", nativeSearchUsesExa: true, effortConfigId: "effort",
      isMcpTool: name => name !== "apply_patch" && prefixes.some(prefix => name.startsWith(prefix)) };
  },
  run: acpRun,
});
