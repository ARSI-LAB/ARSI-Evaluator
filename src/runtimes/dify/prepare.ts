import { workflowPlugins } from "./plugin-dependencies.js";
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { publish, defaultRegistryPath, loadRegistry, resolveDifyConsole } from "./publish.js";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { formatError, redactDiagnostic } from "../../core/errors/diagnostics.js";
import { classifyError } from "../../core/errors/classify.js";
import { acquireRuntimeLock } from "../../infrastructure/runtime-installation/lock.js";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { RuntimeError } from "../shared/runtime-process.js";
import type { ResourceIdentity } from "../shared/resource-tree.mjs";
import { preparedAttempt, sameCandidate } from "../shared/preparation-state.js";
import { inspect } from "./assets/resources.mjs";
import type { DifyOptions } from "./config.js";
import { consumeDify } from "./protocol.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";
import type { ModelConfig } from "../../core/contracts/config.js";
import { assertDifyFileWorkflow } from "./multimodal.js";
import { assertDifyModelCapabilities } from "./model-capabilities.js";
import { createPrivateState } from "../shared/native-state.js";
import { attachmentModalities } from "../../core/validation/multimodal.js";

export async function prepareDify(
  resourcePath: string | undefined,
  options: DifyOptions,
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: ResourceIdentity,
  model?: ModelConfig,
): Promise<PreparedSolver> {
  if (model?.reasoningEffort !== undefined)
    throw new RuntimeError(
      "CONFIG_INVALID",
      "Dify reasoning effort is configured in the published workflow; service reasoningEffort overrides require a separate workflow publishing design",
    );
  const runtime = session.runtime;
  if (!runtime?.root || !runtime.identity)
    throw new RuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "Dify requires an environment-prepared runtime",
    );
  const execute = async (apiKey: string, appId: string, receipt?: { installationId: string; reused: boolean }) => {
    const local = runtime.persistent;
    const path = local ? join : posix.join;
    const native = await createPrivateState(session, context.signal);
    return preparedAttempt(
      native.release,
      async (input, solveSignal) => {
        if (input.mcpServers?.length || input.skillsDirectories?.length) {
          throw new EvaluatorError(
            "CONFIG_INVALID",
            "Dify task-local skill directories and MCP servers cannot be installed into the remote workflow",
          );
        }
        requireInputModalities(input, model?.inputModalities ?? ["text"]);
        if (input.attachments?.length && !options.filesInput)
          throw new EvaluatorError(
            "CONFIG_INVALID",
            "Dify attachments require solver.config.dify.filesInput",
          );
        if (input.attachments?.length && options.filesInput) {
          if (!resourcePath) throw new RuntimeError("CONFIG_INVALID", "Missing Dify file workflow");
          const models = await assertDifyFileWorkflow(resourcePath, options.filesInput, model?.name ?? "");
          const capabilities = await assertDifyModelCapabilities(
            options.baseUrl,
            models,
            attachmentModalities(input.attachments),
            solveSignal,
          );
          await writeFile(
            join(context.paths.execution, "dify-model-capabilities.json"),
            JSON.stringify(capabilities) + "\n",
          );
        }
        const media = await loadAttachments(input, session, { ...context, signal: solveSignal });
        solveSignal.throwIfAborted();
        return session.start(
          {
            executable: local ? process.execPath : "node",
            args: [path(runtime.root, "dify", "runner.mjs")],
            cwd: session.workdir,
            env: local ? runtimeProcessEnvironment(native.env) : native.env,
            inheritEnv: false,
            input: Buffer.from(
              `${JSON.stringify({
                schemaVersion: 1,
                baseUrl: options.baseUrl,
                apiKey,
                task: input.prompt,
                ...(media.length ? { media, filesInput: options.filesInput } : {}),
                appId,
                attempt: context.key,
                outputDir: session.executionOutputDir,
                ...(receipt ? { resourceDigest: candidate.digest, ...receipt } : {}),
              })}\n`,
              "utf8",
            ),
          },
          solveSignal,
        );
      },
      (handle, solveContext, solveSignal) => consumeDify(handle, solveContext, solveSignal, apiKey),
      ["text", "image", "pdf"],
    );
  };
  if (options.appId) {
    const key = process.env.DIFY_APP_API_KEY?.trim();
    if (!key)
      throw new RuntimeError("MODEL_AUTH_FAILED", "Published Dify apps require DIFY_APP_API_KEY");
    return execute(key, options.appId);
  }
  if (!resourcePath) throw new RuntimeError("CONFIG_INVALID", "Missing Dify workflow resources");
  const service = createHash("sha256").update(options.baseUrl).digest("hex").slice(0, 24);
  const registryPath =
    options.registryPath ?? join(dirname(defaultRegistryPath()), "dify", service, "installations.json");
  const signal = context.signal;
  const release = await acquireRuntimeLock(`${registryPath}.evaluator.lock`, signal);
  try {
    // Recheck even when the SDK can reuse an installation: the source is locked for this run.
    sameCandidate(candidate, await inspect(resourcePath));
    signal.throwIfAborted();
    const records = await loadRegistry(registryPath);
    if (
      records.some(
        (record) =>
          record.digest === candidate.digest && record.baseUrl?.replace(/\/+$/, "") !== options.baseUrl,
      )
    ) {
      throw new RuntimeError(
        "ENV_RUNTIME_INSTALL_FAILED",
        "Dify installation belongs to a different service; select another solver.config.dify.registryPath",
      );
    }
    const env = { ...process.env, DIFY_BASE: options.baseUrl };
    const reused = records.some((record) => record.digest === candidate.digest && record.appId !== undefined);
    const credentials = reused && !(await workflowPlugins(resourcePath)).size ? undefined : await resolveDifyConsole(env);
    const secrets = [credentials?.adminApiKey, credentials?.password].filter(
      (value): value is string => !!value,
    );
    const installed = await publish(resourcePath, candidate.digest, {
      env,
      registryPath,
      fetchFn: async (url, init) => {
        signal.throwIfAborted();
        // Console writes are not repeatable: pass cancellation, but never retry an import or publish.
        const response = await fetch(url, { ...init, signal });
        return {
          status: response.status,
          text: await response.text(),
          setCookie: response.headers.getSetCookie(),
        };
      },
    }).catch((error: unknown) => {
      signal.throwIfAborted();
      const failure = classifyError(error, { phase: "install", secrets });
      // The outer boundary does not know dynamically resolved Console credentials.
      throw new EvaluatorError(
        "ENV_RUNTIME_INSTALL_FAILED",
        `Dify install: ${redactDiagnostic(failure.message, secrets)}`,
        failure.details,
        { cause: new Error(formatError(error, secrets)) },
      );
    });
    // SDK registry records contain the Service API key; do not copy them into run artifacts.
    await chmod(registryPath, 0o600);
    sameCandidate(candidate, { digest: installed.digest, harness: installed.harness });
    sameCandidate(candidate, await inspect(resourcePath));
    if (!installed.apiKey)
      throw new RuntimeError("MODEL_AUTH_FAILED", "Dify installation carries no Service API key");
    if (!installed.appId)
      throw new RuntimeError("SOLVER_PROTOCOL_INVALID", "Dify installation carries no appId");
    signal.throwIfAborted();
    await mkdir(context.paths.execution, { recursive: true });
    await writeFile(
      join(context.paths.execution, "installation.json"),
      JSON.stringify({
        ...candidate,
        installationId: installed.installationId,
        appId: installed.appId,
        reused: installed.reused,
        runtimeIdentity: runtime.identity,
      }),
      { mode: 0o600 },
    );
    return execute(installed.apiKey, installed.appId, {
      installationId: installed.installationId,
      reused: installed.reused,
    });
  } finally {
    await release();
  }
}
