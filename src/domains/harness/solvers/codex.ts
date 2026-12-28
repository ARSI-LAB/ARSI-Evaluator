import { observeSnapshot } from "./resources.js";
import { mergeServers } from "./capabilities.js";
import type { SkillSnapshot } from "./resources.js";
import type { NativeRuntimeProvider } from "../../../runtimes/shared/native-solver-source.js";
import { parseAgentOptions, type AgentLimits } from "./agent-limits.js";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, posix } from "node:path";
import type { EnvironmentSession, RuntimeRequirement } from "../../../core/contracts/environment.js";
import type { ServiceBinding } from "../../../core/contracts/plugin.js";
import type { SolveResult } from "../contracts/result.js";
import type { Solver } from "../contracts/solver.js";
import type { AttemptContext, RuntimeProvenance } from "../../../core/contracts/component.js";
import type { PublicTask } from "../contracts/task.js";
import { EvaluatorError } from "../../../core/errors/evaluator-error.js";
import { expectRecord } from "../../../core/validation/input.js";
import { normalizeAllowedHosts } from "../../../core/policies/network-policy.js";
import { sessionToolPolicy, toolPolicyProvenance, unsupportedToolPolicy, type SolverToolPolicy } from "../../../runtimes/shared/solver-tool-policy.js";
import { consumeCodex } from "../../../runtimes/codex/protocol.js";
import { CODEX_ENTRY, CODEX_VERSION, codexRuntimeInstallation } from "../../../runtimes/codex/runtime.js";
import { loadAttachments, requireInputModalities } from "../../../runtimes/multimodal/input.js";
import { authenticationEvidence, subscription, type HarnessBinding } from "../../../runtimes/shared/subscription.js";

type CodexConfig = SolverToolPolicy & AgentLimits & { shellTool?: "disabled" | "enabled" };

export function parseCodexConfig(value: unknown): CodexConfig {
  const { shellTool, ...config } = expectRecord(value, "codex config");
  const policy = parseAgentOptions(config, "codex");
  if (shellTool !== undefined && shellTool !== "default" && shellTool !== "disabled" && shellTool !== "enabled") {
    throw new TypeError("codex config.shellTool must be default or disabled or enabled");
  }
  if (policy.mcp === "disabled" && policy.webFetch === "enabled" && policy.webSearch !== "enabled") {
    unsupportedToolPolicy("codex", "webFetch: enabled with mcp: disabled requires webSearch: enabled for the native combined tool. Independent fetching requires the evaluator MCP.");
  }
  if (policy.mcp === "disabled" && policy.webFetch === "disabled" && policy.webSearch === "enabled") {
    unsupportedToolPolicy("codex", "webSearch: enabled, webFetch: disabled and mcp: disabled cannot be combined because disabling fetch removes the native combined search/open tool and search-only mode requires the evaluator MCP.");
  }
  if(shellTool==="enabled" && policy.tools==="none")unsupportedToolPolicy("codex","shellTool: enabled conflicts with tools: none");
  return { ...policy, ...(shellTool && shellTool!=="default" ? {shellTool} : {}) };
}

function responsesEndpoint(endpoint: string | null): string {
  const url = endpoint === null ? null : URL.parse(endpoint);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError("codex requires an HTTP(S) base_url without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/u, "");
}

export class CodexSolver implements Solver {
  readonly inputModalities = ["text", "image"] as const;
  private readonly endpoint: string;

  constructor(private readonly binding: HarnessBinding, private readonly policy: CodexConfig = {},
    private readonly provider?: NativeRuntimeProvider, private readonly resources?: SkillSnapshot) {
    if (!("native" in binding) && binding.model.api !== "openai-responses") {
      throw new TypeError("codex requires api: openai-responses on its selected service");
    }
    const settings = resources?.native;
    for (const [key, value] of [
      ["model_reasoning_effort", binding.model.reasoningEffort],
      ["model_context_window", binding.model.contextWindow],
      ["model_auto_compact_token_limit", binding.model.contextWindow],
    ] as const) {
      if (value !== undefined && settings?.[key] !== undefined && settings[key] !== value)
        throw new TypeError("Conflicting Codex " + key + ". Remove the service override or the native setting.");
    }
    this.endpoint = "native" in binding ? "" : responsesEndpoint(binding.model.endpoint);
    if (binding.model.maxTokens !== undefined || binding.model.retry !== undefined) {
      throw new TypeError("codex does not support services.*.maxTokens or services.*.retry");
    }
  }

  requirements(): RuntimeRequirement[] {
    return [{ name: "node", version: "24.x", platform: "any" }, { name: "shell", version: "any", platform: "any" }];
  }

  runtimeInstallation = (signal: AbortSignal) =>
    this.provider?.runtimeInstallation(signal) ?? codexRuntimeInstallation(signal);

  async provenance(signal: AbortSignal): Promise<RuntimeProvenance> {
    signal.throwIfAborted();
    return { ...authenticationEvidence(this.binding),
      ...(this.resources ? { solverResourceContent: this.resources.digest, solverSkillCount: String(this.resources.skills.length) } : {}), ...toolPolicyProvenance(this.policy, "codex-native"),
      ...(this.policy.shellTool === undefined ? {} : { shellTool: this.policy.shellTool }),
      ...(this.provider ? await this.provider.provenance(signal) : { codexVersion: CODEX_VERSION }) };
  }

  async solve(input: PublicTask, session: EnvironmentSession, context: AttemptContext): Promise<SolveResult> {
    observeSnapshot(context, this.resources);
    const policy = sessionToolPolicy("codex", this.policy, session);
    const { signal } = context;
    signal.throwIfAborted();
    const { model, auth } = this.binding;
    if (auth && (!auth.value.trim() || /[\r\n\0]/u.test(auth.value))) {
      throw new EvaluatorError("MODEL_AUTH_FAILED", "codex requires a non-empty, single-line API key on its selected service");
    }
    if (input.attachments?.some(attachment => attachment.kind === "pdf" && attachment.mode === "native")) {
      throw new EvaluatorError("BENCHMARK_UNSUPPORTED", "codex requires PDF attachments in pages mode");
    }
    requireInputModalities(input, model.inputModalities ?? ["text"]);
    const runtime = session.runtime;
    if (runtime?.stateRoot === undefined) {
      throw new EvaluatorError("ENV_RUNTIME_INSTALL_FAILED", "codex requires an environment-prepared runtime with writable state");
    }
    const mapping = session.modelEndpoint;
    const endpoint = mapping?.originEndpoint === model.endpoint ? responsesEndpoint(mapping.baseUrl) : this.endpoint;
    const local = runtime.persistent;
    const path = local ? join : posix.join;
    const home = path(runtime.stateRoot, `attempt-${randomUUID()}`);
    const settings = [
      'approval_policy="never"',
      ...(policy.tools === "none" || policy.subagent === "disabled" ? ["features.multi_agent=false", "features.multi_agent_v2=false"] : []),
      "allow_login_shell=false",
      ...(policy.tools === "none" || policy.webSearch === "disabled" || policy.webFetch === "disabled" ? ['web_search="disabled"'] : policy.webSearch === "enabled" ? ['web_search="live"'] : []),
      "analytics.enabled=false",

      `projects={ ${JSON.stringify(session.workdir)}={ trust_level="${policy.mcp === "disabled" ? "untrusted" : "trusted"}" } }`,
      'shell_environment_policy.inherit="core"',
      "shell_environment_policy.ignore_default_excludes=false",
      'shell_environment_policy.filters.EVALUATOR_CODEX_API_KEY="exclude"',
      ...(model.nativeAuth ? ['model_provider="openai"', 'cli_auth_credentials_store="file"'] : [
      'model_provider="arsi-evaluator"',
      'model_providers.arsi-evaluator.name="ARSI-Evaluator"',
      `model_providers.arsi-evaluator.base_url=${JSON.stringify(endpoint)}`,
      'model_providers.arsi-evaluator.env_key="EVALUATOR_CODEX_API_KEY"',
      'model_providers.arsi-evaluator.wire_api="responses"']),
      ...(model.reasoningEffort === undefined ? [] : [`model_reasoning_effort=${JSON.stringify(model.reasoningEffort)}`]),
      ...(model.contextWindow === undefined ? [] : [`model_context_window=${model.contextWindow}`, `model_auto_compact_token_limit=${model.contextWindow}`]),
    ];
    const media = await loadAttachments(input, session, context);
    const login = await subscription(this.binding, session, home, context.signal);
    try {
      const handle = await session.start({
        executable: local ? process.execPath : "node",
        args: [path(runtime.root, "launch.mjs"), home, path(runtime.root, CODEX_ENTRY),
          // The launcher creates a fresh CODEX_HOME. Its config enables only
          // staged plugins and excludes out-of-scope skills, including for native auth.
          "exec", "--json", "--ephemeral", "--skip-git-repo-check",
          "--color", "never", "--sandbox", "danger-full-access", "--model", model.name,
          ...(policy.tools === "none" || policy.shellTool === "disabled" ? ["--disable", "shell_tool"] : policy.shellTool==="enabled"?["--enable","shell_tool"]:[]),
          ...settings.flatMap(setting => ["-c", setting]), "-"],
        cwd: session.workdir,
        env: {},
        inheritEnv: false,
        input: Buffer.from(JSON.stringify({ toolPolicy: policy, fetchNetwork: typeof session.executionNetwork === "object"
          ? { allowedHosts: normalizeAllowedHosts(session.executionNetwork.allowedHosts) } : session.executionNetwork ?? "bridge",
          outputDir: session.executionOutputDir, nativeConfig: this.resources?.native, isolateSkills: local,
          agentFiles: this.resources?.extra?.filter(f=>f.path.startsWith("subagents/")),
          pluginFiles: this.resources?.extra?.filter(f=>f.path.startsWith("plugins/")), solverSkills: this.resources?.skills, skillsDirectories: input.skillsDirectories, mcpServers: mergeServers(input.mcpServers, this.resources?.servers),
          native: login?.input, apiKey: auth?.value, prompt: input.prompt, media, api: model.api, baseUrl: endpoint, model: model.name }), "utf8"),
      }, signal);
      return await consumeCodex(handle, { ...context, modelName: model.name, prompt: input.prompt }, login?.secrets ?? [auth?.value ?? ""]);
    } finally {
      if (login) await login.dispose();
      else if (local) await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {
        context.warning?.({ code: "CLEANUP_FAILED", message: "Could not remove the temporary Codex state directory" });
      });
    }
  }
}
