import { normalizeAllowedHosts } from "../../core/policies/network-policy.js";
import { pickSolverToolPolicy } from "../shared/solver-tool-policy.js";
import type { PublicTask } from "../../domains/harness/contracts/task.js";
import { resolveModelInput } from "../multimodal/model.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";


import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";

import { canonicalJson } from "../../core/results/run-manifest.js";
import { RuntimeError, cliJson, cliOutput } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";
import { uploadCandidate } from "../shared/candidate-upload.js";
import { inspect } from "./assets/resources.mjs";

import { consumeDsh } from "../dsh/protocol.js";
import { deepagentsModelBinding } from "./model.js";
import {
  DEEPAGENTS_DOCKER_HOME_TARGET,
  DEEPAGENTS_VERSION,
  resolveDeepagentsPythonRuntime,
} from "./runtime.js";

import { acquireRuntimeLock } from "../../infrastructure/runtime-installation/lock.js";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";

import { type HarnessPreparation, checkStagedDigest, hasCode, claimPersistentState, preparedAttempt } from "../shared/preparation-state.js";
import { createPrivateState } from "../shared/native-state.js";

export async function prepareDeepagentsDocker(
  preparation: HarnessPreparation,
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  preparation = { ...preparation, model: await resolveModelInput(preparation.model) };
  const factoryModule = "factoryModule" in candidate ? candidate.factoryModule : undefined;
  if (typeof factoryModule !== "string" || !factoryModule) throw new RuntimeError("CONFIG_INVALID", "DeepAgents graph has no verified run factory");
  const runtime = session.runtime!;
  const version = preparation.harnessVersion ?? DEEPAGENTS_VERSION;
  if (runtime.persistent)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "deepagents docker preparation requires the docker environment");
  const root = runtime.root;
  const resources = await uploadCandidate(session, preparation.path, inspect, candidate, context.signal);
  const home = posix.join(root, DEEPAGENTS_DOCKER_HOME_TARGET);
  const python = posix.join(home, "bin", "python");
  const runner = posix.join(root, "deepagents", "runner.py");
  const native = await createPrivateState(session, context.signal);
  const containerEnv = { ...native.env, PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
  const start = session.start.bind(session);
  const command = (args: string[]) => ({
    executable: "node",
    args: [posix.join(root, "deepagents", "assets", "install.mjs"), ...args],
    cwd: root,
    env: preparation.network?.environment("runtime", containerEnv, "container") ?? containerEnv,
    inheritEnv: false,
    input: null,
  });
  // The image already contains the environment. Verify only the graph and its inputs.
  checkStagedDigest(candidate, await cliJson(start, command([resources, "", candidate.digest]), context.signal));
  const probed = (
    await cliOutput(
      start,
      {
        executable: python,
        args: ["-c", "from importlib.metadata import version; print(version('deepagents'))"],
        cwd: root,
        env: containerEnv,
        inheritEnv: false,
        input: null,
      },
      context.signal,
    )
  ).trim();
  if (probed !== version) {
    throw new RuntimeError(
      "SOURCE_CHANGED",
      `the installed deepagents version ${JSON.stringify(probed)} does not match ${version}`,
    );
  }
  // openai/truststore verifies against the system CA store, which slim task
  // images often lack (no ca-certificates); the venv's certifi CA file is the
  // same trust anchor the httpx stack uses, so export it when present.
  const certifi = (
    await cliOutput(
      start,
      {
        executable: python,
        args: ["-c", "import certifi; print(certifi.where())"],
        cwd: root,
        env: containerEnv,
        inheritEnv: false,
        input: null,
      },
      context.signal,
    ).catch(() => undefined)
  )?.trim();
  context.signal.throwIfAborted();
  const identity = createHash("sha256")
    .update(canonicalJson({ kind: "deepagents-docker", candidate, runtime: runtime.identity }))
    .digest("hex");
  await mkdir(context.paths.execution, { recursive: true });
  await writeFile(
    join(context.paths.execution, "installation.json"),
    JSON.stringify({
      digest: candidate.digest,
      harness: candidate.harness,
      factoryModule,
      imagePrepared: true,
      runtimeIdentity: runtime.identity,
      preparationIdentity: identity,
    }),
    { mode: 0o600 },
  );
  // Model binding is per-attempt environment, not image content. Isolated
  // environments expose the model API at a mapped loopback endpoint; the
  // original configured endpoint stays authoritative in run records.
  const binding = deepagentsModelBinding(preparation.model);
  const selection = { ...binding.selection };
  const mapping = session.modelEndpoint;
  if (mapping && preparation.model.endpoint === mapping.originEndpoint) selection.OPENAI_BASE_URL = mapping.baseUrl;
  return preparedAttempt(
    native.release,
    async (input, signal) =>
      start(
        {
          executable: python,
          args: [runner, "--graph-dir", resources, "--factory-module", factoryModule, "--json"],
          cwd: session.workdir,
          env: {
            PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            LANG: "C.UTF-8",
            ...native.env,
            ...(certifi === undefined || certifi === "" ? {} : { SSL_CERT_FILE: certifi }),
            ...selection,
            EVALUATOR_DEEPAGENTS_DOCKER: "1",
            EVALUATOR_RELAY_NODE: "node",
            EVALUATOR_RELAY_OUTPUT_DIR: session.executionOutputDir,
            EVALUATOR_MEDIA_OUTPUT: session.executionOutputDir,
            ...(binding.secretEnvName === null ? {} : { [binding.secretEnvName]: preparation.auth.value }),
          },
          inheritEnv: false,
          input: await deepagentsInput(preparation, input, session, { ...context, signal }),
        },
        signal,
      ),
    (handle, solveContext, signal) =>
      consumeDsh(handle, { ...solveContext, signal }, preparation.auth.value, undefined, "DEEPAGENTS"),
    ["text", "image", "pdf"],
  );
}

export async function prepareDeepagentsLocal(
  preparation: HarnessPreparation & { deepagentsTarget?: string },
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  preparation = { ...preparation, model: await resolveModelInput(preparation.model) };
  const factoryModule = "factoryModule" in candidate ? candidate.factoryModule : undefined;
  if (typeof factoryModule !== "string" || !factoryModule) throw new RuntimeError("CONFIG_INVALID", "DeepAgents graph has no verified run factory");
  const runtime = session.runtime!;
  if (!runtime.persistent)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "deepagents requires the local environment in this release",
    );
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "runtime requires an environment-prepared state directory",
    );
  const node = process.execPath;
  // Model binding is per-attempt environment, not home content: different
  // model configurations safely share one installation home.
  const binding = deepagentsModelBinding(preparation.model);
  // The installer chooses pip by the presence of PYTHON_BIN. Forward only the
  // selected tool, including Python discovered on PATH when uv is unavailable.
  const installer = await resolveDeepagentsPythonRuntime(context.signal);
  const identity = createHash("sha256")
    .update(canonicalJson({ kind: "deepagents", candidate, runtime: runtime.identity, installer }))
    .digest("hex");
  let state = join(stateRoot, identity.slice(0, 24));
  const installerEntry = join(runtime.root, "deepagents", "assets", "install.mjs");
  const runner = join(runtime.root, "deepagents", "runner.py");
  const constraints = join(runtime.root, "deepagents", "constraints.txt");
  const version = preparation.harnessVersion ?? DEEPAGENTS_VERSION;
  // Cache only the managed virtual environment. Installers, probes and the
  // selected graph all run with the same disposable user directories.
  const native = await createPrivateState(session, context.signal);
  const env = {
    ...runtimeProcessEnvironment(native.env),
    // Deterministic installs: pip/uv must resolve the pinned harness version
    // recorded by the post-install probe, never a drifting range resolution.
    UV_CONSTRAINT: constraints,
    PIP_CONSTRAINT: constraints,
    // Managed interpreters and package caches are shared across virtual environments
    // inside the managed state root instead of re-downloaded per identity.
    UV_PYTHON_INSTALL_DIR: join(stateRoot, ".uv-python"),
    UV_CACHE_DIR: join(stateRoot, ".uv-cache"),
    ...(installer.source === "uv" ? { UV_BIN: installer.command } : { PYTHON_BIN: installer.command }),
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
  const unlock = await acquireRuntimeLock(join(stateRoot, `${identity}.lock`), context.signal).catch(async error => {
    await native.release();
    throw error;
  });
  const release = async () => {
    try { await native.release(); } finally { await unlock(); }
  };
  try {
    if (preparation.deepagentsTarget !== undefined) {
      const override = join(stateRoot, `${identity}.constraints.txt`);
      await writeFile(override, `deepagents @ ${pathToFileURL(join(runtime.root, preparation.deepagentsTarget)).href}\n`, { mode: 0o600 });
      env.UV_CONSTRAINT = env.PIP_CONSTRAINT = override;
    }
    // uv venv refuses to create a venv into an existing directory, so the
    // identity marker is claimed only once the CLI materialized the home;
    // the cross-process lock covers concurrent first installs.
    const exists = await lstat(state).then(
      () => true,
      error => {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      },
    );
    if (exists) {
      state = await claimPersistentState(stateRoot, state, identity);
      if (
        !(await lstat(join(state, "bin", "python")).then(
          () => true,
          error => {
            if (hasCode(error, "ENOENT")) return false;
            throw error;
          },
        ))
      ) {
        // A claimed home without its interpreter is an incomplete install
        // (e.g. a crash before the venv finished); under the lock it owns no
        // running sessions, so recover by discarding and reinstalling.
        await rm(state, { recursive: true, force: true });
        state = join(stateRoot, identity.slice(0, 24));
      }
    }
    const resources = preparation.path;
    if (!resources) throw new RuntimeError("CONFIG_INVALID", "Missing DeepAgents graph directory");
    const staged = await cliJson(start, command([resources, state, candidate.digest]), context.signal);
    const { reused } = checkStagedDigest(candidate, staged);
    const installed = { ...candidate, reused };
    state = await claimPersistentState(stateRoot, state, identity);
    const python = join(state, "bin", "python");
    const probed = (
      await cliOutput(
        start,
        {
          executable: python,
          args: ["-c", "from importlib.metadata import version; print(version('deepagents'))"],
          cwd: runtime.root,
          env,
          inheritEnv: false,
          input: null,
        },
        context.signal,
      )
    ).trim();
    if (probed !== version) {
      throw new RuntimeError(
        "SOURCE_CHANGED",
        `the installed deepagents version ${JSON.stringify(probed)} does not match ${version}`,
      );
    }
    context.signal.throwIfAborted();
    await mkdir(context.paths.execution, { recursive: true });
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({ ...installed, runtimeIdentity: runtime.identity, preparationIdentity: identity }),
      { mode: 0o600 },
    );
    return preparedAttempt(
      release,
      async (input, signal) =>
        start(
          {
            executable: python,
            args: [runner, "--graph-dir", resources, "--factory-module", factoryModule, "--json"],
            cwd: session.workdir,
            env: {
              ...runtimeProcessEnvironment(native.env),
              ...binding.selection,
              EVALUATOR_DEEPAGENTS_DOCKER: "0",
              EVALUATOR_RELAY_NODE: node,
              EVALUATOR_RELAY_OUTPUT_DIR: session.executionOutputDir,
              EVALUATOR_MEDIA_OUTPUT: session.executionOutputDir,
              ...(binding.secretEnvName === null ? {} : { [binding.secretEnvName]: preparation.auth.value }),
            },
            inheritEnv: false,
            input: await deepagentsInput(preparation, input, session, { ...context, signal }),
          },
          signal,
        ),
      (handle, solveContext, signal) =>
        consumeDsh(handle, { ...solveContext, signal }, preparation.auth.value, undefined, "DEEPAGENTS"),
    ["text", "image", "pdf"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}

async function deepagentsInput(preparation: HarnessPreparation, input: PublicTask, session: EnvironmentSession, context: AttemptContext) {
  const { model, options } = preparation;
  requireInputModalities(input, model.inputModalities ?? ["text"]);
  const media = await loadAttachments(input, session, context);
  context.signal.throwIfAborted();
  return Buffer.from(JSON.stringify({
    prompt: input.prompt, media, reasoningEffort: model.reasoningEffort,
    toolPolicy: pickSolverToolPolicy(options),
    mcpServers: options.mcp === "disabled" ? [] : input.mcpServers ?? [],
    skillsDirectories: options.skills === "disabled" ? [] : input.skillsDirectories ?? [],
    imageTools: options.tools !== "none" && model.inputModalities?.includes("image") === true,
    webSearch: options.tools !== "none" && options.webSearch !== "disabled",
    ...(options.webFetch === "enabled" ? { webFetch: typeof session.executionNetwork === "object"
      ? { allowedHosts: normalizeAllowedHosts(session.executionNetwork.allowedHosts) } : {} } : {}),
  }));
}
