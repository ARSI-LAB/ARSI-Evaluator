import { expectRecord } from "../core/validation/input.js";
import { restorePluginActivations } from "../core/plugins/activation.js";
import { openPluginRegistry } from "./plugins/open-registry.js";
import { fingerprintConfig, fingerprintResumeConfig } from "../core/results/run-manifest.js";
import { redactDiagnostic } from "../core/errors/diagnostics.js";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunManifest } from "../core/contracts/result.js";
import { gatewayRun, locateRun } from "../infrastructure/filesystem/run-index.js";
import { submitRetry, controlTransaction } from "./retry-control/mailbox.js";
import { assertResumable } from "../core/recovery/resume.js";
import { isErrorCode } from "../core/errors/registry.js";
import { LocalRunStore } from "../plugins/stores/local.js";
import { matchesRetrySelection } from "../core/recovery/manual-retry.js";
import { identifyNetworkFailure } from "../core/errors/network-failure.js";
import { loadSavedConfig } from "./config.js";
import { loadNetworkConfig } from "../config/network.js";
import { bootstrap } from "./plugins/bootstrap.js";
import { createPluginRuntime } from "./plugins/create-components.js";
import { runEngine } from "./run-engine.js";
import { saveReport } from "./report/index.js";
import type { ProgressListener } from "../core/progress/progress.js";
import { readRunSolverRuntime } from "../infrastructure/ray/solver-runtime-input.js";

async function requireCredentialReferences(path: string): Promise<void> {
  const saved = expectRecord(JSON.parse(await readFile(path, "utf8")), "saved configuration");
  const services = expectRecord(saved.services, "saved services");
  const settings = expectRecord(expectRecord(saved.benchmark, "saved benchmark").config, "saved benchmark.config");
  const fields = saved.benchmarkServiceFields ?? [];
  if (!Array.isArray(fields) || fields.some(key => typeof key !== "string")) throw new TypeError("Invalid benchmark service references");
  const names = [...Object.values(expectRecord(saved.components, "components")).map(item => expectRecord(item, "component").service),
    ...fields.map(key => settings[key])];
  for (const name of names) if (typeof name === "string" && expectRecord(services[name], "saved service").apiKey === "[runtime-provided]")
    throw new Error("Original run used a runtime-only credential without an environment reference");
}

export async function retryRun(options: { networkConfigPath?: string; run: string; unitIds: string[]; errorCode?: string; requestId?: string; reason?: string },
  signal: AbortSignal, log: (text: string) => void, onProgress?: ProgressListener): Promise<number> {
  const code = options.errorCode;
  if (code !== undefined && !isErrorCode(code)) throw new TypeError("Unknown retry error code");
  const gateway = await gatewayRun(options.run);
  if (gateway) {
    if (code !== undefined) throw new TypeError("Ray Jobs retries require explicit unit IDs for cause selection");
    await requireCredentialReferences(gateway.gatewayConfig);
    const config = await loadSavedConfig(gateway.gatewayConfig, process.env, { network: await loadNetworkConfig(options.networkConfigPath), configDirectory: gateway.configDirectory, ...(gateway.patchPath ? { patchPath: gateway.patchPath } : {}) });
    const registry = await openPluginRegistry(gateway.patchPath, { plugins: gateway.plugins.map(plugin => plugin.id) });
    try {
      if (!config.deployment) throw new Error("Saved run has no Ray Jobs deployment");
      const { RayJobsDeployment } = await import("./ray/deployment.js");
      const { parseJobsConfig } = await import("../config/jobs.js");
      const { kind: _kind, ...connection } = config.deployment;
      const deployment = new RayJobsDeployment(parseJobsConfig({ ...connection, ...config.experiment.scheduler.config }),
        createPluginRuntime(config, gateway.configDirectory, gateway.patchPath));
      return await deployment.retryExperiment(options.run, gateway.jobId, { unitIds: options.unitIds, signal, log, pluginVersions: registry.pluginVersions,
        ...(onProgress ? { onProgress } : {}),
        ...(options.requestId ? { requestId: options.requestId } : {}), ...(options.reason ? { reason: redactDiagnostic(options.reason, Object.values(config.auths).map(auth => auth.value)) } : {}) });
    } finally { await registry.dispose(); }
  }
  const directory = await locateRun(options.run);
  const savedConfig = join(directory, "config.yaml");
  const manifestText = await readFile(join(directory, "manifest.json"), "utf8").catch(async (error: unknown) => {
    // A partially initialized directory may contain only its credential references.
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      await requireCredentialReferences(savedConfig);
    throw error;
  });
  const manifest = JSON.parse(manifestText) as RunManifest;
  assertResumable(manifest);
  if (code !== undefined) {
    // Resolve against authoritative attempts with the writer lock. Never send
    // an empty filter to the mailbox, where [] means all eligible retries.
    const store = new LocalRunStore();
    try {
      await store.open(directory);
      const snapshot = await store.snapshot();
      const unitIds = snapshot.records.filter(record =>
        record.errors.some(error => error.code === code) &&
        matchesRetrySelection(record, options.unitIds.length ? options.unitIds : [record.key.unitId]))
        .map(record => record.key.unitId);
      if (!unitIds.length) {
        log("No eligible current attempts for " + code + ". No retry submitted.");
        return 0;
      }
      options = { ...options, unitIds };
    } finally { await store.close(); }
  }
  await requireCredentialReferences(savedConfig);
  const configDirectory = manifest.pluginRuntime?.configDirectory ?? dirname(directory);
  const patchPath = manifest.pluginRuntime?.patchPath;
  // Rebind original service references before admitting work; no model overrides are accepted.
  const config = await loadSavedConfig(join(directory, "config.yaml"), process.env, {
    network: await loadNetworkConfig(options.networkConfigPath), validatePlugins: true, ...(patchPath ? { patchPath } : {}), configDirectory,
  });
  if (fingerprintResumeConfig(config.persisted) !== manifest.configFingerprint) throw new Error("Retry configuration differs from locked run");
  const plugins = restorePluginActivations(manifest.pluginRuntime?.plugins, undefined);
  const registry = await openPluginRegistry(patchPath, { plugins: plugins.map(plugin => plugin.id) });
  try {
    if (fingerprintConfig(registry.pluginVersions) !== fingerprintConfig(manifest.pluginVersions)) throw new Error("Retry plugin/execution versions differ from locked run");
  } finally { await registry.dispose(); }
  const solverRuntimeBinding = await readRunSolverRuntime(directory, signal);
  if (manifest.executorRuntime && (manifest.executorRuntime.digest !== solverRuntimeBinding?.digest ||
      manifest.executorRuntime.entry !== solverRuntimeBinding.entry)) throw new Error("SOURCE_CHANGED: missing or altered runtime archive");
  const submitted = await submitRetry(directory, { unitIds: options.unitIds,
    ...(options.requestId ? { requestId: options.requestId } : {}), ...(options.reason ? { reason: redactDiagnostic(options.reason, Object.values(config.auths).map(auth => auth.value)) } : {}) }, { signal });
  log(`Request ${submitted.request.requestId}: ${submitted.request.status}; ${directory}`);
  if (submitted.active || submitted.request.status !== "pending") return 0;
  const components = await bootstrap(config, configDirectory, patchPath, undefined, undefined, { plugins, signal, prepareRuntime: false,
    ...(solverRuntimeBinding === undefined ? {} : { solverRuntimeBinding }) });
  try {
    // The engine owns the exclusive RunStore lock; a second CLI cannot write results.
    await components.store.open(directory);
    const snapshot = await components.store.snapshot();
    const selected = snapshot.records.filter(record => matchesRetrySelection(record, options.unitIds));
    const sourceFailure = code === undefined && !snapshot.run.source && snapshot.run.failure?.code === "NETWORK_FAILURE" && identifyNetworkFailure([
      snapshot.run.failure, ...(snapshot.run.failure.causes ?? []),
    ], { phase: "prepare", component: "source" }) !== null;
    await components.store.close();
    if (!selected.length && !sourceFailure) {
      await controlTransaction(directory, async state => {
        const request = state.requests.find(item => item.requestId === submitted.request.requestId)!;
        request.status = "rejected"; request.message = "No current eligible failures";
      });
      log("No current tasks qualify for recovery; no attempt was created."); return 0;
    }
    const result = await runEngine({ components, config, signal, resumeDirectory: directory,
      ...(sourceFailure ? {} : { retryUnitIds: selected.map(record => record.key.unitId) }), retryRequestId: submitted.request.requestId,
      ...(onProgress ? { onProgress } : {}) });
    await saveReport(components.store, components.metrics, components.reporter, components.protocol.codec);
    log(`Run ${result.run.runId}: ${result.run.status}; ${join(directory, "report.md")}`);
    return result.run.status === "completed" ? 0 : result.run.status === "cancelled" ? 130 : 1;
  } finally { await components.dispose(); }
}
