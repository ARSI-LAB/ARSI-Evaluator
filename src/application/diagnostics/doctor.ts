import { execFile } from "node:child_process";
import { access, readFile, lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createConnection } from "node:net";
import { connect } from "node:tls";
import { promisify } from "node:util";
import type { LoadedConfig } from "../../config/loaded.js";
import { runtimeSelection } from "../../core/policies/service-bindings.js";
import { redactDiagnostic } from "../../core/errors/diagnostics.js";
import { JobsClient } from "../../infrastructure/ray/jobs-client.js";
import { parseJobsConfig } from "../../config/jobs.js";
import type { PluginRegistry } from "../plugins/open-registry.js";
import { loadedConfigSecrets } from "../config.js";

type Check = { name: string; status: "passed" | "failed" | "not-checked"; detail: string };
const execute = promisify(execFile);

export async function diagnose(config: LoadedConfig, file: string, signal: AbortSignal, registry: PluginRegistry): Promise<Check[]> {
  const checks: Check[] = [{ name: "configuration", status: "passed", detail: "Configuration, credential variables, plugins and component combinations validated" }];
  const directory = dirname(resolve(file));
  const secrets = loadedConfigSecrets(config);
  const check = async (name: string, run: () => Promise<unknown>) => {
    signal.throwIfAborted();
    name = redactDiagnostic(name, secrets);
    try { await run(); signal.throwIfAborted(); checks.push({ name, status: "passed", detail: "Available" }); }
    catch (error) { signal.throwIfAborted(); checks.push({ name, status: "failed", detail: redactDiagnostic(error instanceof Error ? error.message : String(error), secrets) }); }
  };
  const executable = (name: string, args: string[]) => check(name, () => execute(name, args, { signal, timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }));
  if (config.deployment) {
    const { kind: _kind, ...connection } = config.deployment;
    await check("Ray Jobs credential and CA", () => JobsClient.create(parseJobsConfig(connection), path => resolve(directory, path), Object.values(config.auths).map(auth => auth.value)));
    await check("Ray Jobs TLS", async () => {
      const url = new URL(config.deployment?.endpoint ?? "");
      const ca = await readFile(resolve(directory, connection.caFile));
      await new Promise<void>((resolveCheck, reject) => {
        const socket = connect({ host: url.hostname, port: Number(url.port || 443), servername: url.hostname, ca, rejectUnauthorized: true });
        const abort = () => socket.destroy(new Error("Diagnostic cancelled", { cause: signal.reason }));
        signal.addEventListener("abort", abort, { once: true });
        socket.once("close", () => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
        socket.setTimeout(5000, () => socket.destroy(new Error("Ray Jobs TLS timeout")));
        socket.once("secureConnect", () => { socket.destroy(); resolveCheck(); });
        socket.once("error", reject);
      });
    });
    checks.push({ name: "execution nodes", status: "not-checked", detail: "Verify remote Python, Docker, plugin deployment and model permissions on the execution nodes" });
  } else {
    const env = config.experiment.environment;
    if (env.name === "docker" && config.experiment.scheduler.name !== "ray") await executable(String(env.config.dockerExecutable ?? "docker"), ["version", "--format", "{{.Server.Version}}"]);
    if (config.experiment.scheduler.name === "ray") {
      await executable(String(config.experiment.scheduler.config.pythonExecutable ?? "python"), ["-c", "import ray; print(ray.__version__)"]);
      const collector = config.experiment.scheduler.config.collector;
      if (collector && typeof collector === "object") {
        for (const [field, path] of Object.entries(collector)) {
          if ((field === "certFile" || field === "keyFile") && typeof path === "string") {
            await check(`collector ${field}`, () => access(resolve(directory, path)));
          }
        }
      }
      checks.push({ name: "execution nodes", status: "not-checked", detail: "Verify remote Docker, runtimes and plugins on the execution nodes" });
      const endpoint = config.experiment.scheduler.config.endpoint;
      if (typeof endpoint === "string" && endpoint.startsWith("ray://")) await check("Ray TCP", async () => {
        const url = new URL(endpoint);
        await new Promise<void>((resolveCheck, reject) => {
          const socket = createConnection({ host: url.hostname, port: Number(url.port), signal });
          socket.setTimeout(5000, () => socket.destroy(new Error("Ray TCP timeout")));
          socket.once("connect", () => { socket.destroy(); resolveCheck(); }); socket.once("error", reject);
        });
      });
      else checks.push({ name: "Ray cluster", status: "not-checked", detail: "auto/local clusters are not started during diagnostics" });
    }
  }
  const { experiment } = config;
  const serviceBindings: Record<string, string | undefined> = {
    benchmark: runtimeSelection(experiment)?.service,
    ...Object.fromEntries(Object.entries(experiment.components).map(([slot, item]) => [slot, item.service])),
  };
  for (const entry of registry.ctx.evaluator.experimentCommands(experiment, "doctor")) {
    // Jobs prepares solver inputs on the submitting host. Other checks belong to the cluster.
    if (config.deployment && entry.role !== experiment.runtimeSlot) continue;
    signal.throwIfAborted();
    try {
      const context = { directory, signal, check };
      if (entry.reporting) {
        await entry.commands.doctor?.(entry.config, context);
      } else {
        const service = serviceBindings[entry.role];
        const serviceKey = service === undefined ? undefined : config.auths[service]?.value;
        await entry.commands.doctor?.(entry.config, { ...context, experiment, origins: config.resolution?.origins ?? {},
          ...(serviceKey === undefined ? {} : { serviceKey }) });
      }
    } catch (error) {
      signal.throwIfAborted();
      checks.push({ name: redactDiagnostic(entry.name, secrets), status: "failed", detail: redactDiagnostic(error instanceof Error ? error.message : String(error), secrets) });
    }
  }
  if (!config.deployment) {
    const source = config.experiment.benchmark.config.source;
    const localPath = config.experiment.benchmark.config.localPath;
    if (typeof localPath === "string") await check("local dataset", async () => {
      const info = await lstat(resolve(directory, localPath));
      if (!info.isFile() && !info.isDirectory()) throw new Error("localPath must be a regular file or directory");
    });
    if (source && typeof source === "object" && "kind" in source && source.kind === "local" && "path" in source && typeof source.path === "string") {
      const path = source.path;
      await check("local source", () => access(resolve(directory, path)));
    }
  }
  checks.push({ name: "model and task execution", status: "not-checked", detail: "Model calls and real tasks are not executed. Separate network probes check downloads; run warmup to validate the selected task data and images." });
  return checks;
}
