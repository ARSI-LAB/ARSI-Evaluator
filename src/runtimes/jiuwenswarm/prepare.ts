import { normalizeAllowedHosts } from "../../core/policies/network-policy.js";
import { pickSolverToolPolicy } from "../shared/solver-tool-policy.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { ReasoningEffort } from "../../core/contracts/config.js";
import { expectRecord } from "../../core/validation/input.js";

import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";

import { canonicalJson } from "../../core/results/run-manifest.js";
import { RuntimeError, cliJson, cliOutput } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";

import { JIUWENSWARM_DOCKER_RESOURCES_TARGET, JIUWENSWARM_DOCKER_HOME_TARGET, JIUWENSWARM_LOCAL_SOURCE_TARGET, JIUWENSWARM_PROCESS_CLI_MARKER, JIUWENSWARM_PROCESS_CLI_NAME, JIUWENSWARM_TIMEOUT_SECONDS, JIUWENSWARM_VERSION, jiuwenswarmProcessCliProbe, resolveJiuwenswarmCommand, resolveJiuwenswarmPython } from "./runtime.js";
import { consumeJiuwenswarm } from "./protocol.js";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";

import { type HarnessPreparation, checkStagedDigest, attemptHome, preparedAttempt } from "../shared/preparation-state.js";
/**
 * Bounded model client timeouts for the jiuwenswarm solver. The env fallback in
 * jiuwenswarm/common/config.py `get_default_models` hardcodes a 1800s transport
 * timeout with no stream-timeout channel, so a stalled upstream holds the LLM
 * call (and its retry rail) far beyond the jiuwenswarm-process budget.
 * `models.defaults` is the only config channel that can bound it: the entries
 * win over the env fallback, and ${ENV} placeholders resolve at read time via
 * the runtime's resolve_env_vars, keeping credentials caller-side.
 */
const JIUWENSWARM_MODEL_CLIENT_TIMEOUTS = `
models:
  defaults:
    - model_client_config:
        api_base: \${API_BASE}
        api_key: \${API_KEY}
        model_name: \${MODEL_NAME}
        client_provider: \${MODEL_PROVIDER}
        endpoint_profile: \${ENDPOINT_PROFILE}
        timeout: 300
        verify_ssl: false
        stream_first_chunk_timeout: 180
        stream_idle_timeout: 120
      model_config_obj: {}
`.trim();

function setNativeReasoningLevel(config: Record<string, unknown>, level: ReasoningEffort): void {
  const legacy = ["reasoning_effort", "thinking", "enable_thinking", "thinking_budget", "thinking_strategy"];
  const extra = { ...expectRecord(config.extra_body ?? {}, "JiuwenSwarm extra_body") };
  // The pinned SDK gives legacy wire controls precedence over reasoning_level.
  // Remove those defaults from the selected preset and keep other template options.
  for (const key of legacy) {
    delete config[key];
    delete extra[key];
  }
  delete extra.reasoning;
  if (config.chat_template_kwargs != null || extra.chat_template_kwargs != null) {
    const template = {
      ...expectRecord(config.chat_template_kwargs ?? {}, "JiuwenSwarm chat_template_kwargs"),
      ...expectRecord(extra.chat_template_kwargs ?? {}, "JiuwenSwarm extra_body chat_template_kwargs"),
    };
    for (const key of legacy) delete template[key];
    delete config.chat_template_kwargs;
    if (Object.keys(template).length) extra.chat_template_kwargs = template;
    else delete extra.chat_template_kwargs;
  }
  if (config.extra_body != null || Object.keys(extra).length) config.extra_body = extra;
  config.reasoning_level = level;
}

/** Merge bounded model client timeouts into the install-written jiuwenswarm
 *  config.yaml without clobbering the resources sections or bootstrap additions. */
export function mergeJiuwenswarmModelConfig(existing: string, images = false,
  reasoning?: { modelName: string; level: ReasoningEffort },
  limits: { maxTokens?: number; maxTurns?: number; contextWindow?: number } = {}): string {
  let doc: Record<string, unknown> = {};
  if (existing.trim() !== "") {
    const parsed = parseYaml(existing);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
  }
  doc.sandbox = { ...expectRecord(doc.sandbox ?? {}, "JiuwenSwarm sandbox"), enabled: false };
  doc.permissions = { ...expectRecord(doc.permissions ?? {}, "JiuwenSwarm permissions"), enabled: false };
  const additions = parseYaml(JIUWENSWARM_MODEL_CLIENT_TIMEOUTS) as Record<string, unknown>;
  const react = expectRecord(doc.react ?? {}, "JiuwenSwarm react");
  if (limits.maxTurns !== undefined) react.max_iterations = limits.maxTurns;
  if (limits.contextWindow !== undefined) {
    react.context_engine_config = {
      ...expectRecord(react.context_engine_config ?? {}, "JiuwenSwarm context engine"),
      enabled: true, context_window_tokens: limits.contextWindow,
    };
  }
  if (limits.maxTurns !== undefined || limits.contextWindow !== undefined) doc.react = react;
  if (images && react.enable_read_image_multimodal === false)
    throw new RuntimeError("CONFIG_INVALID", "JiuwenSwarm react.enable_read_image_multimodal disables native image input");
  const models = (doc.models ?? {}) as Record<string, unknown>;
  const additionsModels = (additions.models ?? {}) as Record<string, unknown>;
  const fallback = (additionsModels.defaults as Record<string, unknown>[])[0]!;
  const clientDefaults = fallback.model_client_config as Record<string, unknown>;
  const defaults = models.defaults;
  if (defaults !== undefined && !Array.isArray(defaults))
    throw new RuntimeError("CONFIG_INVALID", "jiuwenswarm models.defaults must be an array");
  const entries = (Array.isArray(defaults) && defaults.length ? defaults : [models.default ?? fallback])
    .map(entry => expectRecord(entry, "jiuwenswarm model entry"));
  let primary: (typeof entries)[number] | undefined;
  if (reasoning !== undefined) {
    const candidates = entries.filter(entry => {
      const client = expectRecord(entry.model_client_config ?? {}, "jiuwenswarm model_client_config");
      const name = client.model_name ?? clientDefaults.model_name;
      return name === reasoning.modelName || name === "${MODEL_NAME}" || name === "${AGENT_MODEL_NAME}";
    });
    primary = candidates.find(entry => entry.is_default === true) ?? candidates[0];
    if (primary === undefined)
      throw new RuntimeError("CONFIG_INVALID", `JiuwenSwarm has no model entry for the selected service model ${reasoning.modelName}`);
  }
  const merged = entries.map(model => {
    const requestConfig = expectRecord(model.model_config_obj ?? {}, "jiuwenswarm model_config_obj");
    const configured: Record<string, unknown> = { ...requestConfig };
    if (reasoning !== undefined && model === primary) setNativeReasoningLevel(configured, reasoning.level);
    if (limits.maxTokens !== undefined) configured.max_tokens = limits.maxTokens;
    if (limits.contextWindow !== undefined) configured.context_window = limits.contextWindow;
    if (images && (model.model_client_config as Record<string, unknown> | undefined)?.supports_vision === false)
      throw new RuntimeError("CONFIG_INVALID", "JiuwenSwarm model supports_vision disables native image input");
    // Bound transport waits without replacing the installed model request
    // configuration (output limits, reasoning effort and other resources settings).
    return { ...model, model_client_config: {
      ...clientDefaults,
      ...(model.model_client_config as Record<string, unknown> | undefined),
      ...(images ? { supports_vision: true } : {}),
      timeout: clientDefaults.timeout,
      stream_first_chunk_timeout: clientDefaults.stream_first_chunk_timeout,
      stream_idle_timeout: clientDefaults.stream_idle_timeout,
    }, model_config_obj: configured };
  });
  return stringifyYaml({ ...doc, ...(images ? { react: { ...react, enable_read_image_multimodal: true } } : {}), models: { ...models, defaults: merged } });
}

function jiuwenswarmLimits({ model, options }: HarnessPreparation) {
  return {
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(options.limits?.maxTurns === undefined ? {} : { maxTurns: options.limits.maxTurns }),
  };
}

function jiuwenswarmReasoning({ model }: HarnessPreparation) {
  return model.reasoningEffort === undefined ? undefined : { modelName: model.name, level: model.reasoningEffort };
}

function configureJiuwenswarmTools(config: string, preparation: HarnessPreparation<{ jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number }>, root: string, local: boolean, network: EnvironmentSession["executionNetwork"]) {
  const doc = expectRecord(parseYaml(config), "JiuwenSwarm config");
  const mcp = expectRecord(doc.mcp ?? {}, "JiuwenSwarm MCP");
  const servers = mcp.servers ?? [];
  if (!Array.isArray(servers)) throw new RuntimeError("CONFIG_INVALID", "JiuwenSwarm mcp.servers must be an array");
  const options = preparation.options;
  if (options.webFetch === "enabled" && options.tools !== "none") {
    const modes = expectRecord(doc.modes ?? {}, "JiuwenSwarm modes");
    const code = expectRecord(modes.code ?? {}, "JiuwenSwarm code mode");
    const tools = code.tools ?? [];
    if (!Array.isArray(tools)) throw new RuntimeError("CONFIG_INVALID", "JiuwenSwarm modes.code.tools must be an array");
    if (!tools.includes("web_fetch_webpage")) {
      doc.modes = { ...modes, code: { ...code, tools: [...tools, "web_fetch_webpage"] } };
    }
  }
  if (options.mcp === "disabled") {
    return stringifyYaml({ ...doc, mcp: { ...mcp, servers: [] } });
  }
  const path = local ? join : posix.join;
  const entry = path(root, "runtimes", "shared", "assets", "search-stdio.mjs");
  const existing = servers.filter(server => server?.args?.[0] !== entry);
  const search = options.webSearch !== "disabled";
  const fetch = options.webFetch !== "disabled";
  if (options.tools === "none" || !search && !fetch) return stringifyYaml({ ...doc, mcp: { ...mcp, servers: existing } });
  const configArg = JSON.stringify({ search, fetch,
    ...(typeof network === "object" ? { allowedHosts: normalizeAllowedHosts(network.allowedHosts) } : {}) });
  let name = "evaluator-search";
  while (existing.some(server => server?.name === name)) name += "-fallback";
  return stringifyYaml({ ...doc, mcp: { ...mcp, servers: [...existing, { name, enabled: true, transport: "stdio",
    command: local ? process.execPath : "node", args: [entry, "--serve", configArg] }] } });
}

function imageInputEnabled(preparation: HarnessPreparation<{ jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number }>): boolean {
  if (preparation.model.reasoningEffort !== undefined && preparation.model.api !== "openai-completions")
    throw new RuntimeError("CONFIG_INVALID", "JiuwenSwarm reasoningEffort requires openai-completions");
  const enabled = preparation.model.inputModalities?.includes("image") === true;
  if (enabled && preparation.model.api !== "openai-completions")
    throw new RuntimeError("BENCHMARK_UNSUPPORTED", "JiuwenSwarm images require openai-completions");
  return enabled;
}

export async function prepareJiuwenswarm(
  preparation: HarnessPreparation<{ jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number }> & { jiuwenswarmPython?: string },
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  const runtime = session.runtime!;
  // jiuwenswarm-process is a host binary run against an isolated data
  // directory, so this release supports the managed local runtime only.
  if (!runtime.persistent)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "jiuwenswarm requires the local environment in this release",
    );
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "runtime requires an environment-prepared state directory",
    );
  const node = process.execPath;
  const images = imageInputEnabled(preparation);
  // Limits are persisted in config.yaml and participate in the home identity.
  const policy = pickSolverToolPolicy(preparation.options);
  const hasPolicy = Object.keys(policy).length > 0;
  const limits = jiuwenswarmLimits(preparation);
  const reasoning = jiuwenswarmReasoning(preparation);
  const identity = createHash("sha256")
    .update(canonicalJson({ kind: "jiuwenswarm", candidate, runtime: runtime.identity, images, ...limits, ...(hasPolicy ? { toolPolicy: policy } : {}),
      ...(reasoning === undefined ? {} : { reasoning }) }))
    .digest("hex");
  const configuredHome = preparation.options.jiuwenswarmhome;
  const { state, release } = await attemptHome(stateRoot, true, identity, context.signal, configuredHome);
  const installerEntry = join(runtime.root, "jiuwenswarm", "assets", "install.mjs");
  const env = {
    ...runtimeProcessEnvironment(),
    HOME: state,
    USERPROFILE: state,
    AGENT_MODEL_PROVIDER: "OpenAI",
    AGENT_MODEL_NAME: preparation.model.name,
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
    const staged = await cliJson(start, command([preparation.path ?? "", state, candidate.digest]), context.signal);
    const { skills } = checkStagedDigest(candidate, staged);
    const installed = { ...candidate, home: state, skillsStaged: skills };
    context.signal.throwIfAborted();
    await mkdir(context.paths.execution, { recursive: true });
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({ ...installed, runtimeIdentity: runtime.identity, preparationIdentity: identity }),
      { mode: 0o600 },
    );
    let python = preparation.jiuwenswarmPython;
    if (python === undefined) {
      const jiuwenswarm = await resolveJiuwenswarmCommand(process.env);
      if (jiuwenswarm === undefined) {
        throw new RuntimeError(
          "ENV_RUNTIME_INSTALL_FAILED",
          "cannot resolve jiuwenswarm-process; set JIUWENSWARM_BIN or JIUWENSWARM_CHECKOUT to the pinned runtime",
        );
      }
      python = await resolveJiuwenswarmPython(jiuwenswarm.command);
    }
    const endpoint = preparation.model.endpoint;
    if (endpoint === null)
      throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "jiuwenswarm solver requires a model endpoint");
    const configPath = join(state, "config", "config.yaml");
    const installedConfig = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    await mkdir(dirname(configPath), { recursive: true });
    const configured = mergeJiuwenswarmModelConfig(installedConfig, images, reasoning, limits);
    await writeFile(configPath, configureJiuwenswarmTools(configured, preparation, runtime.root, true, session.executionNetwork), { mode: 0o600 });
    return preparedAttempt(
      release,
      async (input, signal) => {
        requireInputModalities(input, preparation.model.inputModalities ?? ["text"]);
        requireInputModalities(input, ["text", "image"]);
        const media = await loadAttachments(input, session, { ...context, signal });
        return start(
          {
            executable: python,
            args: [
              join(runtime.root, "jiuwenswarm", "multimodal-runner.py"),
              input.prompt,
              "--output",
              "json",
              "--cwd",
              session.workdir,
              "--timeout",
              String(preparation.options.jiuwenswarmTimeoutSeconds ?? JIUWENSWARM_TIMEOUT_SECONDS),
              ...(reasoning === undefined ? [] : [`--_model-selection=${reasoning.modelName}`]),
            ],
            cwd: session.workdir,
            env: {
              ...env,
              // jiuwenswarm writes the JSON envelope on stdout; the Windows
              // console default (cp936) cannot encode model output such as
              // U+2212 and aborts the run before any envelope is written.
              PYTHONIOENCODING: "utf-8",
              ...(preparation.jiuwenswarmPython === undefined ? {} : { PYTHONPATH: join(runtime.root, JIUWENSWARM_LOCAL_SOURCE_TARGET) }),
              JIUWENSWARM_DATA_DIR: state,
              ...(hasPolicy ? { EVALUATOR_JIUWENSWARM_TOOL_POLICY: JSON.stringify(policy) } : {}),
              EVALUATOR_RELAY_OUTPUT_DIR: session.executionOutputDir, EVALUATOR_RELAY_NODE: node,
              API_BASE: endpoint,
              API_KEY: preparation.auth.value,
              MODEL_NAME: preparation.model.name,
              MODEL_PROVIDER: "OpenAI",
              ENDPOINT_PROFILE: "openai",
            },
            inheritEnv: false,
            input: Buffer.from(JSON.stringify({ media, mcpServers: input.mcpServers, skillsDirectories: input.skillsDirectories })),
          },
          signal,
        );
      },
      (handle, solveContext, signal) => consumeJiuwenswarm(handle, { ...solveContext, signal, modelName: preparation.model.name }, preparation.auth.value),
      ["text", "image"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}

  /**
   * Docker jiuwenswarm preparation: the harness venv was baked into the solver
   * image at build time, so prepare only cross-checks the baked content against
   * the locked candidate, installs the resources into the container's state root
   * and records the installation evidence. The image is immutable and the
   * container is single-attempt, so no runtime lock is needed.
   */

export async function prepareJiuwenswarmDocker(
  preparation: HarnessPreparation<{ jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number }>,
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  const runtime = session.runtime!;
  if (runtime.persistent)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "jiuwenswarm docker preparation requires the docker environment");
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "runtime requires an environment-prepared state directory",
    );
  const root = runtime.root;
  const resources = posix.join(root, JIUWENSWARM_DOCKER_RESOURCES_TARGET);
  const home = posix.join(root, JIUWENSWARM_DOCKER_HOME_TARGET);
  const installerEntry = posix.join(root, "jiuwenswarm", "assets", "install.mjs");
  const version = preparation.harnessVersion ?? JIUWENSWARM_VERSION;
  const images = imageInputEnabled(preparation);
  // The container is disposable, so the resources home derives from the attempt
  // identity instead of a shared host cache; model binding stays per-attempt
  // environment exactly as in local mode.
  const policy = pickSolverToolPolicy(preparation.options);
  const hasPolicy = Object.keys(policy).length > 0;
  const limits = jiuwenswarmLimits(preparation);
  const reasoning = jiuwenswarmReasoning(preparation);
  const identity = createHash("sha256")
    .update(canonicalJson({ kind: "jiuwenswarm-docker", candidate, runtime: runtime.identity, ...limits, ...(hasPolicy ? { toolPolicy: policy } : {}),
      ...(reasoning === undefined ? {} : { reasoning }) }))
    .digest("hex");
  const state = posix.join(stateRoot, identity.slice(0, 24));
  const env = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: state,
    USERPROFILE: state,
    AGENT_MODEL_PROVIDER: "OpenAI",
    AGENT_MODEL_NAME: preparation.model.name,
  };
  const start = session.start.bind(session);
  const command = (args: string[]) => ({
    executable: "node",
    args: [installerEntry, ...args],
    cwd: root,
    env: preparation.network?.environment("runtime", env, runtime.persistent ? "host" : "container") ?? env,
    inheritEnv: false,
    input: null,
  });
  const staged = await cliJson(start, command([resources, state, candidate.digest]), context.signal);
  const { skills } = checkStagedDigest(candidate, staged);
  const installed = { ...candidate, home: state, skillsStaged: skills };
  // Pull back the install-written config.yaml (resources sections plus the
  // native bootstrap additions), merge bounded model client timeouts
  // under models.defaults, and re-upload: the env fallback in
  // get_default_models hardcodes a 1800s transport timeout, so a stalled
  // upstream holds the LLM call and its retry rail beyond the process budget.
  const configTarget = posix.join(state, "config", "config.yaml");
  const installedConfig = String(
    (
      await cliOutput(
        start,
        {
          executable: "cat",
          args: [configTarget],
          cwd: root,
          env,
          inheritEnv: false,
          input: null,
        },
        context.signal,
      )
    ).trim(),
  );
  const mergedConfig = configureJiuwenswarmTools(
    mergeJiuwenswarmModelConfig(installedConfig, images, reasoning, limits), preparation, root, false, session.executionNetwork);
  const configYaml = join(context.paths.execution, "jiuwenswarm-config.yaml");
  await mkdir(context.paths.execution, { recursive: true });
  await writeFile(configYaml, mergedConfig, { mode: 0o600 });
  await session.upload(configYaml, configTarget, context.signal);
  const probed = (
    await cliOutput(
      start,
      {
        ...jiuwenswarmProcessCliProbe(posix.join(home, "bin", "python")),
        cwd: root,
        env,
        inheritEnv: false,
        input: null,
      },
      context.signal,
    )
  ).trim();
  // SDK imports can emit initialization logs before our final success marker.
  if (probed.split(/\r?\n/u).at(-1) !== JIUWENSWARM_PROCESS_CLI_MARKER) {
    throw new RuntimeError(
      "SOURCE_CHANGED",
      `the solver image does not carry the headless ${JIUWENSWARM_PROCESS_CLI_NAME} CLI (probe returned ${JSON.stringify(probed)})`,
    );
  }
  context.signal.throwIfAborted();
  await mkdir(context.paths.execution, { recursive: true });
  await writeFile(
    join(context.paths.execution, "installation.json"),
    JSON.stringify({
      ...installed,
      harnessVersion: version,
      runtimeIdentity: runtime.identity,
      preparationIdentity: identity,
    }),
    { mode: 0o600 },
  );
  const endpoint = preparation.model.endpoint;
  if (endpoint === null)
    throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "jiuwenswarm solver requires a model endpoint");
  // Isolated environments expose the model API at a mapped loopback endpoint;
  // the original configured endpoint stays authoritative in run records.
  const mapping = session.modelEndpoint;
  const apiBase = mapping && preparation.model.endpoint === mapping.originEndpoint ? mapping.baseUrl : endpoint;
  return preparedAttempt(
    async () => {},
    async (input, signal) => {
      requireInputModalities(input, preparation.model.inputModalities ?? ["text"]);
      requireInputModalities(input, ["text", "image"]);
      const media = await loadAttachments(input, session, { ...context, signal });
      return start(
        {
          executable: posix.join(home, "bin", "python"),
          args: [
            posix.join(root, "jiuwenswarm", "multimodal-runner.py"),
            input.prompt,
            "--output",
            "json",
            "--cwd",
            session.workdir,
            "--timeout",
            String(preparation.options.jiuwenswarmTimeoutSeconds ?? JIUWENSWARM_TIMEOUT_SECONDS),
            ...(reasoning === undefined ? [] : [`--_model-selection=${reasoning.modelName}`]),
          ],
          cwd: session.workdir,
          env: {
            ...env,
            JIUWENSWARM_DATA_DIR: state,
            ...(hasPolicy ? { EVALUATOR_JIUWENSWARM_TOOL_POLICY: JSON.stringify(policy) } : {}),
            EVALUATOR_RELAY_OUTPUT_DIR: session.executionOutputDir, EVALUATOR_RELAY_NODE: "node",
            API_BASE: apiBase,
            API_KEY: preparation.auth.value,
            MODEL_NAME: preparation.model.name,
            MODEL_PROVIDER: "OpenAI",
            ENDPOINT_PROFILE: "openai",
          },
          inheritEnv: false,
          input: Buffer.from(JSON.stringify({ media, mcpServers: input.mcpServers, skillsDirectories: input.skillsDirectories })),
        },
        signal,
      );
    },
    (handle, solveContext, signal) => consumeJiuwenswarm(handle, { ...solveContext, signal, modelName: preparation.model.name }, preparation.auth.value),
    ["text", "image"],
  );
}
