import { stageAuthentication, officialEnvironment } from "./runtimes/shared/assets/native-auth.mjs";
import { configuredMcpNames, disabledSkillConfig, isolateCodexSkills } from "./codex-skill-config.mjs";
import { stagePlugins, pluginCommand, localMarketplace, stageSolverSkills, stageSkills, taskServers } from "./runtimes/shared/assets/task-resources.mjs";
import { startPolicyRelay } from "./runtimes/shared/assets/model-policy.mjs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { stageAttachments } from "./stage-attachments.mjs";
import { selectedCli, recordSelectedCli } from "./runtimes/shared/assets/selected-cli.mjs";

const [home, entry, ...args] = process.argv.slice(2);
const { executable, prefix } = selectedCli(import.meta.dirname, entry);
const input = JSON.parse(readFileSync(0, "utf8"));
recordSelectedCli(import.meta.dirname, input.outputDir);
const { apiKey, prompt, media = [] } = input;
await mkdir(home, { mode: 0o700 });
let resources;
let relay;
try {
  const { plugins: states, agents, mcp_servers: mcpSettings, ...settingsAtRoot } = input.nativeConfig ?? {};
  const disabled = new Set(Object.entries(states ?? {}).filter(([, v]) => !v.enabled).map(([id]) => id.split("@")[0]));
  const plugins = await stagePlugins(input.pluginFiles?.filter(file => !disabled.has(file.path.split("/")[1])), home);
  for (const file of input.agentFiles ?? []) {
    const name = /^subagents\/([a-zA-Z0-9_-]+)\/agent\.toml$/u.exec(file.path)?.[1];
    if (!name) throw Error("Invalid Codex subagent path");
    await mkdir(join(home, "agents"), { recursive: true, mode: 0o700 });
    await writeFile(join(home, "agents", name + ".toml"), Buffer.from(file.data, "base64"), { flag: "wx", mode: 0o600 });
  }
  if (plugins.length) {
    const install=pluginCommand(home,executable,prefix,{CODEX_HOME:home});
    await install("plugin","marketplace","add",await localMarketplace(plugins,home,true));
    for (const {id} of plugins) await install("plugin","add",id+"@evaluator");
  }
  const policy = input.toolPolicy ?? {};
  await stageAuthentication(home, input.native);
  const env = { ...(input.native ? officialEnvironment(process.env) : process.env), HOME: home, USERPROFILE: home, CODEX_HOME: home };
  if (!input.native) env.EVALUATOR_CODEX_API_KEY = apiKey;
  // Pass only validated, non-routing native settings. Explicit evaluator flags win.
  const flags = Object.entries(settingsAtRoot).flatMap(([key,value])=>["-c",key+"="+JSON.stringify(value)]);
  for (const [key, value] of Object.entries(agents ?? {})) flags.push("-c", "agents." + key + "=" + value);
  for (const [id, selection] of Object.entries(mcpSettings ?? {})) {
    for (const [key, value] of Object.entries(selection)) {
      flags.push("-c", "mcp_servers." + id + "." + key + "=" + JSON.stringify(value));
    }
  }
  if(flags.length)args.splice(args.indexOf("exec")+1,0,...flags);
  const project = args.find(arg => arg.startsWith("projects="));
  const settings = project ? ["-c", project] : [];
  const configuredNames = () => configuredMcpNames(executable, prefix, env, settings);
  resources = await taskServers(input, false, undefined, configuredNames);
  for (const { name, url, transport, command, args: params } of resources.servers) {
    if(transport==="stdio"){
      args.splice(-1,0,"-c","mcp_servers."+name+".command="+JSON.stringify(command),"-c","mcp_servers."+name+".args="+JSON.stringify(params));
      continue;
    }
    if (transport !== "http") throw Error("This CLI requires streamable HTTP for task MCP");
    if (!/^[a-zA-Z0-9_-]+$/u.test(name)) throw Error("Unsupported MCP server name: " + name);
    args.splice(-1, 0, "-c", "mcp_servers." + name + ".url=" + JSON.stringify(url));
  }
  if (policy.skills !== "disabled") {
    await stageSkills(input.skillsDirectories, join(home, "skills"));
    await stageSolverSkills(input.solverSkills, join(home, "skills"));
  }
  const images = await stageAttachments(home, media);
  if (images.length) args.splice(-1, 0, ...images.map(path => "--image=" + path));
  let cliToken = apiKey;
  if (!input.native) {
    cliToken = randomUUID();
    relay = await startPolicyRelay({ reportObservations: true, outputDir: input.outputDir, captureUsage: true, api: input.api, baseUrl: input.baseUrl, apiKey, token: cliToken,
      disableBuiltinTools: policy.tools === "none", disableMcp: policy.mcp === "disabled" });
    args.splice(-1, 0, "-c", `model_providers.arsi-evaluator.base_url=${JSON.stringify(relay.endpoint)}`);
  }
  // Docker's process adapter places CommandSpec.env in docker exec arguments.
  // Receive the credential over stdin and set it only in the Codex process.
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
  if (relay) env.NO_PROXY = env.no_proxy = noProxy;
  if (!input.native) env.EVALUATOR_CODEX_API_KEY = cliToken;
  if (input.isolateSkills) {
    const summary = await isolateCodexSkills(executable, prefix, env, settings, input);
    if (summary && !process.stderr.writableNeedDrain)
      process.stderr.write("\x1eARSI1" + JSON.stringify({ codexSkills: summary }) + "\x1f");
  } else if (policy.skills === "disabled") {
    const config = await disabledSkillConfig(executable, prefix, env, settings);
    args.splice(-1, 0, "-c", config);
  }
  const cli = spawn(executable, [...prefix, ...args], {
    env,
    stdio: ["pipe", "inherit", "inherit"],
    windowsHide: true,
  });
  const exited = new Promise((resolve, reject) => {
    cli.once("error", reject);
    cli.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    cli.stdin.on("error", error => {
      if (error.code !== "EPIPE") reject(error);
    });
  });
  const terminate = () => { cli.kill("SIGTERM"); };
  process.once("SIGTERM", terminate);
  try {
    cli.stdin.end(prompt, "utf8");
    process.exitCode = await exited;
    process.stdout.write(JSON.stringify({ type: "evaluator.model_usage", ...await relay?.finish() }) + "\n");
  } finally {
    process.removeListener("SIGTERM", terminate);
  }
} finally {
  relay?.close();
  resources?.close?.();
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
