import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { setTimeout } from "node:timers/promises";
import { bindSolverService, fingerprintConfig, redactDiagnostic } from "arsi-evaluator";
import type { Solver, AttemptContext, EnvironmentSession, PublicTask, SolveResult, ServiceBinding, PluginFactoryContext } from "arsi-evaluator";
import { expectNonEmptyString, expectPositiveInteger, expectRecord } from "./validation.js";
import { AisbenchRemoteClient, aisbenchBaseUrl } from "./ssh/client.js";
import { parseCsv } from "./ssh/csv.js";
import { parseWorkload, type AisbenchSshConfig, type AisbenchWorkload } from "./config.js";
import { bundleDigest } from "./ssh/bundle.js";
import { parseAisbenchSummary } from "./evidence.js";

import { nativeFiles } from "./native-benchmark.js";
import { parseNativeConfig } from "./native-config.js";
import { readNativeGroups } from "./native-results.js";

export class AisbenchSshSolver implements Solver {
  constructor(private readonly config: AisbenchSshConfig, private readonly runtime: PluginFactoryContext) {}
  requirements() { return []; }
  async provenance() { return { bundleDigest: await bundleDigest(), aisbenchVersion: this.config.remote.aisbenchVersion }; }
  async solve(input: PublicTask, _session: EnvironmentSession, context: AttemptContext): Promise<SolveResult> {
    await mkdir(context.paths.agent, { recursive: true });
    const trajectory = join(context.paths.agent, "trajectory.jsonl");
    const event = (seq: number, type: "start" | "end", data: Record<string, string>) =>
      JSON.stringify({ schemaVersion: 1, key: context.key, seq, at: new Date().toISOString(), type, data }) + "\n";
    await writeFile(trajectory, event(1, "start", { solver: "aisbench-ssh" }), { mode: 0o600 });
    const result = await this.measure(input, context);
    await appendFile(trajectory, event(2, "end", { status: "completed", finalText: result.finalText }));
    return result;
  }

  private async measure(input: PublicTask, context: AttemptContext): Promise<SolveResult> {
    const payload = input.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new TypeError("Invalid AISBench payload");
    const digest = await bundleDigest();
    if (!["aisbench", "aisbench-native"].includes(String(payload.kind)) || payload.schemaVersion !== 1 || payload.bundleDigest !== digest) throw new TypeError("Invalid AISBench task bundle");
    if (payload.kind === "aisbench") {
      const workload = parseWorkload(payload.workload);
      const observations = await runAisbench(this.config, bindSolverService(this.runtime), workload, digest, context);
      return { finalText: `AISBench completed ${workload.dataCount} requests at concurrency ${workload.concurrency}`,
        usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations };
    }
    const native = parseNativeConfig(payload.native);
    const uploads = await nativeFiles(native, this.runtime, context.signal);
    if (fingerprintConfig(uploads.map(({ path, sha256 }) => ({ path, sha256, origin: "experiment" }))) !== fingerprintConfig(payload.files ?? null))
      throw new TypeError("Native AISBench configuration files changed after task preparation");
    const action = native.multimodalAction;
    const dataOnly = action === "prepare" || action === "validate";
    const service = dataOnly ? undefined : bindSolverService(this.runtime);
    const workingDirectory = this.config.remote.workingDirectory ?? this.config.remote.aisbenchWorkPath;
    const root = await runRemote(this.config, service, { native, uploads, ...(workingDirectory ? { workingDirectory } : {}) }, digest, context);
    let datasetOperation;
    let expectedRequests;
    if (native.multimodalGeneration || native.multimodalManifest) {
      const plan = expectRecord(JSON.parse(await readFile(join(root, "native-plan.json"), "utf8")), "AISBench native plan");
      const summary = expectRecord(plan.multimodalGeneration, "multimodal manifest summary");
      const count = expectPositiveInteger(summary.requests, "manifest requests");
      if (dataOnly) {
        if (plan.multimodalAction !== action) throw new Error("Unexpected multimodal operation in remote evidence");
        datasetOperation = { action, manifestPath: expectNonEmptyString(summary.manifestPath, "manifestPath"),
          manifestSha256: expectNonEmptyString(summary.manifestSha256, "manifestSha256"), requests: count };
      } else if (!native.pressureSeconds && !native.options?.pressure) expectedRequests = native.dataCount ?? count;
    }
    const groups = dataOnly ? [] : await readNativeGroups(root, native.concurrency, expectedRequests);
    const observations = { kind: "aisbench-native", schemaVersion: 1, taskId: input.id, taskDigest: fingerprintConfig(payload),
      bundleDigest: digest, aisbenchVersion: this.config.remote.aisbenchVersion, groups, ...(datasetOperation ? { datasetOperation } : {}) };
    await writeFile(join(context.paths.agent, "native-summary.json"), JSON.stringify(observations, null, 2) + "\n");
    return { finalText: datasetOperation ? `AISBench multimodal ${action} completed: ${datasetOperation.manifestPath}`
      : `AISBench exited successfully; ${groups.length} native performance groups found`,
      usage: { inputTokens: null, outputTokens: null, totalTokens: null }, observations };
  }
}

export async function runAisbench(settings: AisbenchSshConfig, service: ServiceBinding, workload: AisbenchWorkload,
  digest: string, context: AttemptContext) {
  const root = await runRemote(settings, service, { workload }, digest, context);
  const rows = parseCsv(await readFile(join(root, "aisbench_result.csv"), "utf8"));
  const observations = parseAisbenchSummary({ schemaVersion: 1, kind: "aisbench", workload, bundleDigest: digest, aisbenchVersion: settings.remote.aisbenchVersion, rows });
  await writeFile(join(context.paths.agent, "aisbench-summary.json"), JSON.stringify(observations, null, 2) + "\n");
  return observations;
}

async function runRemote(settings: AisbenchSshConfig, service: ServiceBinding | undefined, request: Record<string, unknown>,
  digest: string, context: AttemptContext): Promise<string> {
  const apiKey = service?.auth.value ?? "";
  const client = new AisbenchRemoteClient(settings, digest);
  const identity = createHash("sha256").update(JSON.stringify([context.key.runId, context.key.taskId])).digest("hex");
  const jobDir = posix.join(settings.remote.workRoot, "jobs", identity);
  const config = { ...request,
    ...(service ? { serviceEndpoint: service.model.endpoint, model: service.model.name, apiKey,
      endpoint: aisbenchBaseUrl(expectNonEmptyString(service.model.endpoint, "aisbench service endpoint")) } : {}),
    ...(settings.tokenizerPath ? { tokenizerPath: settings.tokenizerPath } : {}),
    pythonExecutable: settings.remote.pythonExecutable, ...(settings.remote.aisbenchWorkPath ? { aisbenchWorkPath: settings.remote.aisbenchWorkPath } : {}),
    aisbenchVersion: settings.remote.aisbenchVersion, podInfo: settings.podInfo };
  // Stable across credentials rotation and attempt retries; remote private config is never persisted locally.
  const fingerprint = fingerprintConfig({ ...config, apiKey: "", bundleDigest: digest });
  const root = join(context.paths.artifacts, "aisbench");
  await mkdir(root, { recursive: true });
  await mkdir(context.paths.agent, { recursive: true });
  await writeFile(join(context.paths.agent, "remote-job.json"), JSON.stringify({ jobDir, fingerprint, bundleDigest: digest }) + "\n");
  const session = join(context.paths.agent, "session.jsonl");
  const sessionLine = (operation: string, fields: Record<string, string | number | null> = {}) =>
    JSON.stringify({ at: new Date().toISOString(), operation, ...fields }) + "\n";
  await writeFile(session, sessionLine("deploy", { fingerprint }), { mode: 0o600 });
  let previousStatus: string | undefined;
  const readStatus = async (offset: number, signal: AbortSignal) => {
    const status = await client.status(jobDir, fingerprint, offset, signal);
    const entry = { state: status.state, phase: redactDiagnostic(status.phase, [apiKey]), exitCode: status.exitCode };
    const serialized = JSON.stringify(entry);
    if (serialized !== previousStatus) {
      await appendFile(session, sessionLine("status", entry));
      previousStatus = serialized;
    }
    return status;
  };
  let started = false, terminal = false, collected = false;
  const log = async (text: string) => {
    const safe = redactDiagnostic(text, [apiKey]);
    if (safe) { await appendFile(join(context.paths.agent, "remote.log"), safe); context.activity?.({ lines: safe.split(/\r?\n/u).filter(Boolean).slice(-20) }); }
  };
  try {
    context.activity?.({ message: "AISBench: deploying remote runner" });
    await client.deploy(context.signal);
    let status = await readStatus(0, context.signal);
    if (["missing", "failed", "cancelled"].includes(status.state)) {
      started = true; // start response can be lost; cancellation must still find the job.
      await client.call("start", jobDir, fingerprint, { config, restartToken: context.key.attemptId }, context.signal);
      await appendFile(session, sessionLine("start"));
    } else started = true;
    let offset = 0;
    for (;;) {
      status = await readStatus(offset, context.signal);
      await log(status.log); offset = status.offset;
      context.activity?.({ message: `AISBench: ${status.phase} (${status.state})`, activity: Boolean(status.log) });
      if (status.state !== "running") break;
      await setTimeout(settings.remote.pollIntervalSeconds * 1000, undefined, { signal: context.signal });
    }
    terminal = ["completed", "failed", "cancelled"].includes(status.state);
    if (!terminal) throw new Error("Remote measurement state is unconfirmed");
    await client.download(jobDir, fingerprint, root, context.signal); collected = true;
    if (status.state !== "completed" || status.exitCode !== 0) throw new Error(`AISBench remote measurement ${status.state} (exit ${status.exitCode}); see collected artifacts`);
    return root;
  } catch (error) {
    if (started && !terminal) {
      try {
        await client.call("cancel", jobDir, fingerprint, {}, AbortSignal.timeout(30000));
        const stopped = await client.status(jobDir, fingerprint, 0, AbortSignal.timeout(30000));
        if (!["completed", "failed", "cancelled"].includes(stopped.state)) throw new Error("Cancellation not terminal");
      } catch {
        await writeFile(join(root, "cleanup-unconfirmed.json"), JSON.stringify({ jobDir, fingerprint }));
        await log("\nRemote cancellation unconfirmed; inspect remote-job.json before restarting.\n");
      }
    }
    if (started && !collected) {
      try { await client.download(jobDir, fingerprint, root, AbortSignal.timeout(30000)); }
      catch { await log("\nRemote artifact collection incomplete; remote job retained for recovery.\n"); }
    }
    throw error;
  }
}
