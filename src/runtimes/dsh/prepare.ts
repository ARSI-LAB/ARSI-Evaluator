import { normalizeAllowedHosts } from "../../core/policies/network-policy.js";
import { resolveModelInput } from "../multimodal/model.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";
import { consumePiRunner } from "../pi/process.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join, posix } from "node:path";
import { parse, stringify } from "yaml";
import { pickSolverToolPolicy } from "../shared/solver-tool-policy.js";
import { expectRecord } from "../../core/validation/input.js";

import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";

import { canonicalJson } from "../../core/results/run-manifest.js";
import { RuntimeError, cliJson, cliOutput } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";
import { DSH_VERSION } from "./runtime.js";

import { DSH_AUTH_ENV, DSH_ENDPOINT_PROVIDER, dshModelPatch, dshPermissionPatch, dshSdkPatch } from "./model.js";
import { consumeDsh } from "./protocol.js";
import { parseDshFields } from "./profile-fields.js";

import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { localDshMedia, localDshLauncher, type LocalDsh } from "./local-runtime.js";

import { type HarnessPreparation, observedInstallation, attemptHome, writeHomeConfig, preparedAttempt } from "../shared/preparation-state.js";
export async function prepareDsh(
  preparation: HarnessPreparation<{ dshhome?: string; dshprofile?: string }> & { localDsh?: LocalDsh; dshEntry?: string; dshSdkBase?: string },
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  preparation = { ...preparation, model: await resolveModelInput(preparation.model) };
  const runtime = session.runtime!;
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "runtime requires an environment-prepared state directory",
    );
  const local = runtime.persistent;
  const path = local ? join : posix.join;
  const node = local ? process.execPath : "node";
  const profile = preparation.options.dshprofile ?? "evaluator";
  const policy = pickSolverToolPolicy(preparation.options);
  const { tools, webSearch, webFetch } = policy;
  const restricted = Object.keys(policy).length > 0;
  const permissionPatch = dshPermissionPatch();
  // Isolated environments expose the model API at a mapped loopback endpoint;
  // the original configured endpoint stays authoritative in run records.
  const mapping = session.modelEndpoint;
  const { api, endpoint } = preparation.model;
  const relay = endpoint && !/[?#]/u.test(endpoint) && api &&
    ["openai-completions", "openai-responses", "anthropic-messages"].includes(api)
    ? path(runtime.root, "runtimes", "dsh", "assets", "relay.mjs") : undefined;
  const modelPatch =
    mapping && preparation.model.endpoint === mapping.originEndpoint
      ? dshModelPatch({ ...preparation.model, endpoint: mapping.baseUrl })
      : dshModelPatch(preparation.model);
  // Preserve existing cache identities when the default profile is used.
  const identity = createHash("sha256")
    .update(
      canonicalJson({
        candidate,
        runtime: runtime.identity,
        modelPatch,
        permissions: permissionPatch,
        ...(restricted ? { toolPolicy: policy } : {}),
        ...(profile === "evaluator" ? {} : { profile }),
      }),
    )
    .digest("hex");
  const configuredHome = local ? preparation.options.dshhome : undefined;
  const customHome = configuredHome !== undefined;
  const { state, release } = await attemptHome(stateRoot, local, identity, context.signal, configuredHome);
  const home = state;
  let dsh = preparation.dshEntry ? path(runtime.root, preparation.dshEntry)
    : path(runtime.root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const installerEntry = path(runtime.root, "dsh", "assets", "install.mjs");
  const systemEnv = local
    ? runtimeProcessEnvironment()
    : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
  const hostPath = Object.entries(systemEnv).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const env = {
    ...systemEnv,
    PATH: `${path(runtime.root, "node_modules", ".bin")}${local ? delimiter : ":"}${hostPath}`,
    HOME: home,
    USERPROFILE: home,
    DSH_BIN: dsh,
    DSH_HOME: home,
    DSH_PERMISSION_MODE: "danger-full-access",
    DSH_TELEMETRY_DISABLED: "1",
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
    const outputHook = path(runtime.root, "dsh-output-hook.mjs");
    if (local && preparation.localDsh) dsh = await localDshLauncher(preparation.localDsh, state, outputHook);
    env.HOME = home;
    env.DSH_BIN = dsh;
    env.USERPROFILE = home;
    env.DSH_HOME = home;
    const resources = local || !preparation.path ? preparation.path ?? "" : path(state, "resources");
    const profileText = !preparation.path ? undefined : await readFile(join(preparation.path, "cordis.patch.yml"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const profileFields = profileText === undefined ? [] : parseDshFields(profileText, true);
    if (!local && preparation.path) await session.upload(preparation.path, resources, context.signal);
    const staged = await cliJson(start, command([resources, home, candidate.digest, profile]), context.signal);
    const { plugins } = observedInstallation(context, preparation, candidate, staged);
    const installed = { ...candidate, home, profile, pluginsStaged: plugins };
    await mkdir(context.paths.execution, { recursive: true });
    const modelFile = join(context.paths.execution, "model.patch.yaml");
    const permissions = join(context.paths.execution, "permissions.patch.yaml");
    const modelContent = relay ? JSON.stringify(parse(modelPatch)) : modelPatch;
    await writeFile(modelFile, modelContent, { mode: 0o600 });
    await writeFile(permissions, permissionPatch, { mode: 0o600 });
    const patch = path(state, "permissions.patch.yaml");
    const modelOverlay = path(state, "model.patch.yaml");
    if (customHome) {
      // This user-selected host directory is outside the environment's
      // managed upload roots; only the local solver writes these two files.
      await writeHomeConfig(modelOverlay, modelContent);
      await writeHomeConfig(patch, permissionPatch);
    } else {
      await session.upload(modelFile, modelOverlay, context.signal);
      await session.upload(permissions, patch, context.signal);
    }
    const overlays = [modelOverlay, patch];
    const enabled = profileFields.filter(({ id }) =>
      id.startsWith("mcpServers/") ? policy.mcp !== "disabled" : policy.subagent !== "disabled");
    if (enabled.length) {
      const nativePatch = path(state, "native.patch.yaml");
      const content = stringify(enabled.map(entry => entry.patch), { lineWidth: 0 });
      if (customHome) await writeHomeConfig(nativePatch, content);
      else {
        const file = join(context.paths.execution, "native.patch.yaml");
        await writeFile(file, content, { mode: 0o600 });
        await session.upload(file, nativePatch, context.signal);
      }
      overlays.push(nativePatch);
    }
    const fallbackFetch = webFetch !== "disabled" && policy.mcp !== "disabled";
    const fallback = candidate.harness.actualVersion === DSH_VERSION && tools !== "none" &&
      (webSearch !== "disabled" || fallbackFetch);
    const network = session.executionNetwork;
    {
      const policyPatch = path(state, "tools.patch.yaml");
      const rows: Record<string, unknown>[] = relay ? [] : [
        { insert: [{ id: "evaluator-usage", name: path(runtime.root, "runtimes", "dsh", "assets", "usage.mjs") }] },
      ];
      if (restricted) {
        rows.push({ insert: [{ id: "evaluator-tool-policy", name: path(runtime.root, "dsh-tool-policy.mjs"), config: policy }] });
      }
      if (fallback) {
        rows.push({ insert: [{ id: "evaluator-search", name: path(runtime.root, "runtimes", "dsh", "assets", "search.mjs"),
          config: { search: webSearch !== "disabled", fetch: fallbackFetch,
            ...(typeof network === "object" ? { allowedHosts: normalizeAllowedHosts(network.allowedHosts) } : {}) } }] });
      }
      if (tools === "none") rows.unshift({ id: "tool-executor-native", disabled: false }, { id: "tool-executor-ptc", disabled: true });
      if (restricted) {
        const dump = await cliOutput(start, {
          executable: node, args: [dsh, "--profile", profile, "--dump-config"], cwd: session.workdir,
          env, inheritEnv: false, input: null,
        }, context.signal);
        const tree: unknown = parse(dump);
        if (!Array.isArray(tree)) throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "DSH composed Profile is not a patch list");
        for (const item of tree) {
          if (typeof item?.name !== "string" || typeof item.id !== "string") continue;
          const module = item.name.replace(/^@deepseek-ai\/dsh-/u, "");
          if ((policy.mcp === "disabled" && ["mcp-client", "mcp-resources"].includes(module)) ||
              (policy.skills === "disabled" && /^(skill($|-)|tool-skill$)/u.test(module)) ||
              (policy.subagent === "disabled" && /^(tool-)?subagent($|-)/u.test(module))) {
            rows.unshift({ id: item.id, disabled: true });
          }
          if (module === "tool-web" && (webSearch || webFetch)) {
            rows.unshift({ id: item.id,
              ...(webSearch === "enabled" || webFetch === "enabled" ? { disabled: false } : {}),
              config: { ...expectRecord(item.config ?? {}, "DSH tool-web config"),
                ...(webSearch === undefined ? {} : { search: webSearch === "enabled" }),
                ...(webFetch === undefined ? {} : { fetch: webFetch === "enabled" }) },
            });
          }
        }
      }
      const content = stringify(rows);
      if (customHome) await writeHomeConfig(policyPatch, content);
      else {
        const file = join(context.paths.execution, "tools.patch.yaml");
        await writeFile(file, content, { mode: 0o600 });
        await session.upload(file, policyPatch, context.signal);
      }
      overlays.push(policyPatch);
    }
    context.signal.throwIfAborted();
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({ ...installed, runtimeIdentity: runtime.identity, preparationIdentity: identity }),
      { mode: 0o600 },
    );
    return preparedAttempt(
      release,
      async (input, signal) => {
        const attemptOverlays = [...overlays];
        const resources: Record<string, unknown>[] = [];
        if (policy.mcp !== "disabled") {
          for (const [index, server] of (input.mcpServers ?? []).entries()) {
            if (enabled.some(entry => entry.id.toLowerCase() === "mcpservers/" + server.name.toLowerCase()))
              throw new RuntimeError("CONFIG_INVALID", "Duplicate DSH MCP server");
            if (server.transport !== "http") throw new RuntimeError("CONFIG_INVALID", "DSH task MCP requires streamable HTTP");
            resources.push({ id: "evaluator-task-mcp-" + index, name: "@deepseek-ai/dsh-mcp-client",
              config: { transport: "streamable-http", serverName: server.name, url: server.url, failOnStartupError: true } });
          }
        }
        if (policy.skills !== "disabled" && input.skillsDirectories?.length) {
          resources.push({ id: "evaluator-task-skills", name: "@deepseek-ai/dsh-skill-filesystem",
            config: { providerName: "evaluator-task", includeDefaultRoots: false, customSkillDirs: input.skillsDirectories } });
        }
        if (resources.length) {
          const file = join(context.paths.execution, "task-resources.patch.yaml");
          const overlay = path(state, "task-resources.patch.yaml");
          const content = stringify([{ insert: resources }]);
          await writeFile(file, content, { mode: 0o600 });
          if (customHome) await writeHomeConfig(overlay, content);
          else await session.upload(file, overlay, signal);
          attemptOverlays.push(overlay);
        }
        if (input.attachments?.length) {
          if (candidate.harness.actualVersion !== undefined && candidate.harness.actualVersion !== DSH_VERSION) {
            throw new RuntimeError("BENCHMARK_UNSUPPORTED", `DSH multimodal input requires validated version ${DSH_VERSION}`);
          }
          requireInputModalities(input, (preparation.model.inputModalities ?? ["text"]).filter(kind => kind !== "pdf"));
          if (local && preparation.localDsh) {
            const { entry, version } = preparation.localDsh;
            const { diagnostic } = await localDshMedia(entry, version);
            if (diagnostic) throw new RuntimeError("BENCHMARK_UNSUPPORTED", diagnostic);
          }
          const media = await loadAttachments(input, session, { ...context, signal });
          const sdkPatch = join(context.paths.execution, "sdk.patch.yaml");
          await writeFile(sdkPatch, dshSdkPatch(profile, session.workdir));
          const sdkOverlay = path(state, "sdk.patch.yaml");
          if (customHome) await writeHomeConfig(sdkOverlay, await readFile(sdkPatch, "utf8"));
          else await session.upload(sdkPatch, sdkOverlay, signal);
          signal.throwIfAborted();
          return start({ executable: node, args: [path(runtime.root, "dsh-multimodal-runner.mjs")], cwd: session.workdir,
            env: { ...env, [DSH_AUTH_ENV]: preparation.auth.value }, inheritEnv: false,
            input: Buffer.from(JSON.stringify({ dsh, home, profile, relay, key: context.key, patches: [...attemptOverlays, sdkOverlay],
              moduleBase: local && preparation.localDsh ? preparation.localDsh.entry
                : path(runtime.root, preparation.dshSdkBase ?? "package.json"),
              workdir: session.workdir, outputDir: session.executionOutputDir, prompt: input.prompt, media,
              provider: preparation.model.endpoint === null ? preparation.model.provider : DSH_ENDPOINT_PROVIDER, model: preparation.model.name,
              reasoningEffort: preparation.model.reasoningEffort })), }, signal);
        }
        return start(
          {
            executable: node,
            args: [...(relay ? [relay] : []), ...(local && preparation.localDsh ? [] : ["--import", outputHook]), dsh, "--profile", profile,
              ...attemptOverlays.flatMap(overlay => ["--patch", overlay]), "--json"],
            cwd: session.workdir,
            env: { ...env, [DSH_AUTH_ENV]: preparation.auth.value, EVALUATOR_DSH_OUTPUT_DIR: session.executionOutputDir },
            inheritEnv: false,
            input: Buffer.from(input.prompt),
          },
          signal,
        );
      },
      (handle, solveContext, signal, input) => input.attachments?.length
        ? consumePiRunner(handle, preparation.auth.value, join(solveContext.paths.execution, "stderr.log"), signal, solveContext.warning, solveContext.activity, solveContext.observeModelRequest, solveContext.observeRuntime)
        : consumeDsh(handle, { ...solveContext, signal, environment: session, modelName: preparation.model.name }, preparation.auth.value),
      ["text", "image"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}
