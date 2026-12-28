import { pickSolverToolPolicy } from "../shared/solver-tool-policy.js";
import { loadAttachments } from "../multimodal/input.js";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";

import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";

import type { JsonValue } from "../../core/contracts/task.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import { RuntimeError, cliJson } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";

import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";


import { piFetchOptions, projectRunnerInput } from "./protocol.js";
import { consumePiRunner } from "./process.js";

import { type HarnessPreparation, observedInstallation, attemptHome, preparedAttempt } from "../shared/preparation-state.js";
export async function preparePi(
  preparation: HarnessPreparation<{ pi?: { settings?: Record<string, JsonValue> } & import("../shared/solver-tool-policy.js").WebToolNames }> & { piArtifactDigest: string | undefined },
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
): Promise<PreparedSolver> {
  const runtime = session.runtime!;
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "Pi requires an environment-prepared state directory");
  const local = runtime.persistent;
  const path = local ? join : posix.join;
  const node = local ? process.execPath : "node";
  const settings = preparation.options.pi?.settings ?? {};
  const { pi } = preparation.options;
  const toolAccess = {
    ...pickSolverToolPolicy(preparation.options),
    ...(pi?.webSearchTools === undefined ? {} : { webSearchTools: pi.webSearchTools }),
    ...(pi?.webFetchTools === undefined ? {} : { webFetchTools: pi.webFetchTools }),
  };
  const toolConfig = Object.keys(toolAccess).length ? { toolAccess } : {};
  const identity = createHash("sha256")
    .update(canonicalJson({ kind: "pi", candidate, runtime: runtime.identity, settings, ...toolConfig,
      ...(preparation.model.reasoningEffort === undefined ? {} : { reasoningEffort: preparation.model.reasoningEffort }) } as JsonValue))
    .digest("hex");
  const { state, release } = await attemptHome(stateRoot, local, identity, context.signal);
  const home = path(state, "home");
  const installerEntry = path(runtime.root, "pi", "assets", "install.mjs");
  const runner = path(runtime.root, "dist", "runtimes", "pi", "runner.js");
  const resources = path(runtime.root, "resources");
  const env = {
    ...(local ? runtimeProcessEnvironment() : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" }),
    HOME: state,
    USERPROFILE: state,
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
    env.HOME = home;
    env.USERPROFILE = home;
    const staged = await cliJson(start, command([resources, home, candidate.digest]), context.signal);
    const { extensions } = observedInstallation(context, preparation, candidate, staged);
    const installed = { ...candidate, home, extensionsStaged: extensions };
    await mkdir(context.paths.execution, { recursive: true });
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({
        ...installed,
        runtimeIdentity: runtime.identity,
        preparationIdentity: identity,
        artifactDigest: preparation.piArtifactDigest,
      }),
      { mode: 0o600 },
    );
    const codingAgentDir = path(home, "agent");
    return preparedAttempt(
      release,
      async (input, signal) => {
        const mapping = session.modelEndpoint;
        const model = mapping && preparation.model.endpoint === mapping.originEndpoint
          ? { ...preparation.model, endpoint: mapping.baseUrl }
          : preparation.model;
        const runnerInput = projectRunnerInput({
            ...(input.attachments?.length ? { media: await loadAttachments(input, session, { ...context, signal }) } : {}),
          key: context.key,
          input,
          model,
          auth: preparation.auth,
          workdir: session.workdir,
          outputDir: session.executionOutputDir,
          piConfigDir: codingAgentDir,
          piSettings: settings,
          ...toolConfig,
          ...piFetchOptions(toolAccess, session.executionNetwork),
        });
          signal.throwIfAborted();
          return start(
          {
            executable: node,
            args: [runner],
            cwd: session.workdir,
            env: {},
            input: Buffer.from(`${JSON.stringify(runnerInput)}\n`, "utf8"),
          },
          signal,
        );
      },
      (handle, solveContext, signal) =>
        consumePiRunner(handle, preparation.auth.value, join(solveContext.paths.execution, "stderr.log"), signal, solveContext.warning, solveContext.activity, solveContext.observeModelRequest,
          event => solveContext.observeRuntime?.(preparation.resourceObservations?.scope === "builtin"
            && event && typeof event === "object" && !Array.isArray(event) && event.scope === "user"
            ? { ...event, scope: "builtin" } : event)),
      ["text", "image"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}
