import { expectRecord } from "../../core/validation/input.js";
import { resolveModelInput } from "../multimodal/model.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join, posix } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { ModelConfig } from "../../core/contracts/config.js";

import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";

import { canonicalJson } from "../../core/results/run-manifest.js";
import { RuntimeError, cliJson, cliOutput } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";

import { checkHermesLocalResources, hermesLocalTools } from "./tool-policy.js";
import { HERMES_VERSION, hermesToolEnvironment } from "./runtime.js";
import { HERMES_AUTH_ENV, hermesModelSettings } from "./model.js";
import { consumeHermes } from "./protocol.js";

import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";

import { type HarnessPreparation, checkStagedDigest, hasCode, attemptHome, writeHomeConfig, preparedAttempt } from "../shared/preparation-state.js";
/** Merge the solver's model_aliases into the install-written Hermes config.yaml
 *  without clobbering model.default/model.provider owned by the resources install. */
function mergeHermesModelConfig(existing: string, model: ModelConfig, root: string, node: string, search: boolean): string {
  let doc: Record<string, unknown> = {};
  if (existing.trim() !== "") {
    const parsed = parseYaml(existing);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
  }
  doc.terminal = { ...expectRecord(doc.terminal ?? {}, "Hermes terminal"), backend: "local" };
  doc.approvals = { ...expectRecord(doc.approvals ?? {}, "Hermes approvals"), mode: "off" };
  if (search) {
    const servers = expectRecord(doc.mcp_servers ?? {}, "Hermes mcp_servers");
    let name = "evaluator-search";
    while (Object.hasOwn(servers, name) && (servers[name] as { args?: unknown[] } | null)?.args?.[0] !== root) name += "-fallback";
    doc.mcp_servers = { ...servers, [name]: { command: node,
      args: [root, "--serve", JSON.stringify({ fetch: true })] } };
  }
  const additions = parseYaml(hermesModelSettings(model)) as Record<string, unknown>;
  if (model.inputModalities?.includes("image")) {
    const agent = doc.agent && typeof doc.agent === "object" && !Array.isArray(doc.agent) ? doc.agent as Record<string, unknown> : {};
    if (agent.image_input_mode === "text") throw new RuntimeError("CONFIG_INVALID", "Hermes agent.image_input_mode=text conflicts with image input");
    const currentModel = doc.model && typeof doc.model === "object" && !Array.isArray(doc.model) ? doc.model as Record<string, unknown> : {};
    return stringifyYaml({ ...doc, ...additions, model: { ...currentModel, supports_vision: true }, agent: { ...agent, image_input_mode: "native" } });
  }
  return stringifyYaml({ ...doc, ...additions });
}

export async function prepareHermes(
  preparation: HarnessPreparation<{ hermeshome?: string }>,
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  preparation = { ...preparation, model: await resolveModelInput(preparation.model) };
  const runtime = session.runtime!;
  // Hermes is provisioned into the runtime root at build time (see
  // hermesRuntimeInstallation), so it runs under any environment, not just
  // the managed local runtime.
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "runtime requires an environment-prepared state directory",
    );
  const local = runtime.persistent;
  const path = local ? join : posix.join;
  const node = local ? process.execPath : "node";
  const locked = hermesLocalTools(preparation.options);
  if (locked && preparation.path) await checkHermesLocalResources(preparation.path, context.signal);
  const version = preparation.harnessVersion ?? HERMES_VERSION;
  const identity = createHash("sha256")
    .update(
      canonicalJson({ kind: "hermes", candidate, runtime: runtime.identity, settings: hermesModelSettings(preparation.model),
        endpoint: preparation.model.endpoint, inputModalities: preparation.model.inputModalities ?? ["text"] }),
    )
    .digest("hex");
  const configuredHome = local ? preparation.options.hermeshome : undefined;
  const customHome = configuredHome !== undefined;
  const { state, release } = await attemptHome(stateRoot, local, identity, context.signal, configuredHome);
  const installerEntry = path(runtime.root, "hermes", "assets", "install.mjs");
  // The provisioned launcher copies dependency state into HERMES_HOME.
  // Plugin activation and solving must both see the private --home directory.
  const provisionHome = path(runtime.root, ".hermes");
  const systemEnv = local
    ? runtimeProcessEnvironment()
    : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
  const hostPath = Object.entries(systemEnv).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const env = {
    ...systemEnv,
    ...hermesToolEnvironment(runtime.root),
    // native installation enables plugins by spawning `hermes` from PATH, so the
    // prepared launcher must precede any host installation.
    PATH: `${path(runtime.root, "hermes-agent", ".hermes", "bin")}${local ? delimiter : ":"}${hostPath}`,
    ...(locked && !local ? { UV_OFFLINE: "1" } : {}),
    HOME: state,
    USERPROFILE: state,
    HERMES_HOME: state,
  };
  const start = session.start.bind(session);
  const command = (args: string[]) => ({
    executable: node,
    args: [installerEntry, ...args],
    cwd: runtime.root,
    env: preparation.network?.environment("runtime", env, runtime.persistent ? "host" : "container") ?? env,
    inheritEnv: false,
    input: null,
  });
  try {
    env.HOME = state;
    env.USERPROFILE = state;
    env.HERMES_HOME = state;
    const resources = local || !preparation.path ? preparation.path ?? "" : path(state, "resources");
    if (!local && preparation.path) await session.upload(preparation.path, resources, context.signal);
    if (locked && !local) {
      // Hermes PM runs a frozen sync on plugin activation. Its writable cache
      // lives under the isolated home, separate from the provisioned cache.
      await cliOutput(start, {
        executable: node,
        args: ["-e", "require('node:fs').cpSync(process.argv[1], process.argv[2], { recursive: true, verbatimSymlinks: true })",
          path(provisionHome, "cache", "uv"), path(state, "cache", "uv")],
        cwd: runtime.root, env, inheritEnv: false, input: null,
      }, context.signal);
    }
    const staged = await cliJson(start, command([resources, state, candidate.digest]), context.signal);
    const { plugins } = checkStagedDigest(candidate, staged);
    const installed = { ...candidate, home: state, pluginsStaged: plugins };
    context.signal.throwIfAborted();
    // Merge the solver's model_aliases into the install-written config.yaml
    // without clobbering model.default/model.provider owned by the preparation.
    const target = path(state, "config.yaml");
    const existing = local ? await readFile(target, { encoding: "utf8", signal: context.signal }).catch(error => {
      if (!hasCode(error, "ENOENT")) throw error;
      return "";
    }) : await cliOutput(start, { executable: "cat", args: [target], cwd: state, env, inheritEnv: false, input: null }, context.signal);
    const mapping = session.modelEndpoint;
    const model = mapping && preparation.model.endpoint === mapping.originEndpoint
      ? { ...preparation.model, endpoint: mapping.baseUrl } : preparation.model;
    const merged = mergeHermesModelConfig(existing, model,
      path(runtime.root, "runtimes", "shared", "assets", "search-stdio.mjs"), node,
      preparation.options.tools !== "none" && preparation.options.webSearch !== "disabled" && preparation.options.mcp !== "disabled");
    const configYaml = join(context.paths.execution, "hermes-config.yaml");
    await mkdir(context.paths.execution, { recursive: true });
    await writeFile(configYaml, merged, { mode: 0o600 });
    if (customHome) {
      await writeHomeConfig(target, merged);
    } else {
      await session.upload(configYaml, target, context.signal);
    }
    context.signal.throwIfAborted();
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({ ...installed, runtimeIdentity: runtime.identity, preparationIdentity: identity }),
      { mode: 0o600 },
    );
    const usageFile = join(context.paths.execution, "usage.json");
    const runtimeUsageFile = local ? usageFile : path(session.executionOutputDir, "usage.json");
    const liveEventId = randomUUID();
    let taskConfigWritten = false;
    return preparedAttempt(
      async () => {
        try {
          if (local && taskConfigWritten) await writeHomeConfig(target, merged);
        } finally { await release(); }
      },
      async (input, signal) => {
        requireInputModalities(input, (preparation.model.inputModalities ?? ["text"]).filter(kind => kind !== "pdf"));
        if (input.attachments?.length && preparation.model.api !== "openai-completions") throw new RuntimeError("BENCHMARK_UNSUPPORTED", "Hermes image input requires the validated openai-completions route");
        if (locked && (input.mcpServers?.length || input.skillsDirectories?.length))
          throw new RuntimeError("CONFIG_INVALID", "Locked Hermes cannot load task MCP servers or external skills");
        if (input.mcpServers?.length || input.skillsDirectories?.length) {
          const doc = expectRecord(parseYaml(merged), "Hermes config");
          const servers = expectRecord(doc.mcp_servers ?? {}, "Hermes mcp_servers");
          for (const server of input.mcpServers ?? []) {
            if (Object.hasOwn(servers, server.name)) throw new RuntimeError("CONFIG_INVALID", "Duplicate Hermes MCP server " + server.name);
            servers[server.name] = { url: server.url, transport: server.transport === "http" ? "streamable-http" : "sse" };
          }
          const skills = expectRecord(doc.skills ?? {}, "Hermes skills");
          const dirs = skills.external_dirs ?? [];
          if (!Array.isArray(dirs)) throw new RuntimeError("CONFIG_INVALID", "Hermes skills.external_dirs must be an array");
          const taskConfig = stringifyYaml({ ...doc, mcp_servers: servers,
            skills: { ...skills, external_dirs: [...new Set([...dirs, ...(input.skillsDirectories ?? [])])] } });
          taskConfigWritten = true;
          if (local) await writeHomeConfig(target, taskConfig);
          else {
            const file = join(context.paths.execution, "hermes-task.yaml");
            await writeFile(file, taskConfig, { mode: 0o600 });
            await session.upload(file, target, signal);
          }
        }
        const media = await loadAttachments(input, session, { ...context, signal });
        const relay = model.api === "openai-completions" && model.endpoint;
        signal.throwIfAborted();
        return start(
          {
            executable: "bash",
            args: [path(runtime.root, "hermes", "run-provisioned.sh"), "python",
              path(runtime.root, "hermes", "runner.py"), path(runtime.root, "hermes-agent"),
              ...(locked ? ["--toolsets", "terminal,file"] : []),
              "-z", input.prompt, "--usage-file", runtimeUsageFile, "--in", session.workdir, "-m", preparation.model.name,
              ...(preparation.model.reasoningEffort === undefined ? [] : ["--reasoning", preparation.model.reasoningEffort])],
            cwd: session.workdir,
            env: {
              ...env,
              HERMES_HOME: state,
              HERMES_YOLO_MODE: "1",
              ...(model.endpoint && { EVALUATOR_HERMES_ENDPOINT: model.endpoint }),
              ...(relay ? {
                EVALUATOR_RELAY_OUTPUT_DIR: session.executionOutputDir, EVALUATOR_RELAY_NODE: node,
              } : { [HERMES_AUTH_ENV]: preparation.auth.value }),
              OFFICE_AGENT_WORKDIR: path(state, "work", "office-agent"),
              EVALUATOR_HERMES_LIVE_EVENT_ID: liveEventId,
            },
            inheritEnv: false,
            input: relay ? Buffer.from(JSON.stringify({ apiKey: preparation.auth.value, media })) : null,
          },
          signal,
        );
      },
      (handle, solveContext, signal, input) =>
        consumeHermes(handle, { ...solveContext, signal }, preparation.auth.value, usageFile, undefined, {
          harness: "hermes", harnessVersion: version, prompt: input.prompt,
          model: preparation.model.name,
          inputModalities: preparation.model.inputModalities ?? ["text"],
          imageInputMode: preparation.model.inputModalities?.includes("image") ? "native" : "text",
        }, local ? undefined : () => session.download(runtimeUsageFile, usageFile, signal), liveEventId),
      ["text", "image"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}
