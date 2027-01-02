import type { RuntimeStateStorage } from "./runtime-state.js";
import { DockerEnvironmentError } from "../../../infrastructure/containers/error.js";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { removeDockerContainer, stopDockerContainer } from "../../../infrastructure/containers/cleanup.js";
import { captureDockerLogOwnership, makeDockerLogsWritable, restoreDockerLogOwnership } from "../../../infrastructure/containers/log-ownership.js";
import { dockerExecUser, prepareDockerExecutionUser, uploadDockerFile, type DockerExecutionOwner } from "../../../infrastructure/containers/file-access.js";
import type { ContainerPlatform, CommandSpec, EnvironmentSession, EnvironmentSpec, ModelEndpointMapping, ProcessHandle, RuntimeLocation, TransferArtifact, TransferSpec } from "../../../core/contracts/environment.js";
import { validateNetworkPolicy } from "../../../core/policies/network-policy.js";
import { EGRESS_PROXY_ENV } from "../../../infrastructure/network/egress-proxy.js";
import { startDockerProcess } from "../../../infrastructure/containers/process.js";
import { EVALUATOR_NODE_EXECUTABLE, PROCESS_HELPER, type DockerCommand, type PreparedRuntimeImage } from "../../../infrastructure/containers/runtime-contract.js";
import { type PlatformResolution } from "../../../infrastructure/containers/platform.js";
import { DockerComposeProject } from "../../../infrastructure/containers/compose.js";
import { validateTransferSpec } from "../../../infrastructure/filesystem/workspace-transfer.js";
import { exportGitPatch, restoreGitPatch } from "../shared/git-patch.js";
import { startModelForwarder, type GatewayHandle } from "../../../infrastructure/network/model-gateway.js";
import { exportWorkspace, restoreWorkspace } from "../../../infrastructure/filesystem/workspace-transfer.js";
import { assertLinkFree, containerTarget, containerFileTarget } from "./paths.js";

const PROCESS_STOP_GRACE_MS = 500;
export type DockerMetadata = {
  executionUsers?: NonNullable<EnvironmentSpec["executionUsers"]>;
  executionOwner: DockerExecutionOwner;
  executionNetwork?: NonNullable<EnvironmentSpec["network"]>;
  restartedAfterAbort?: boolean;
  kind: "docker";
  materials: "public" | "private";
  platform: ContainerPlatform;
  platformResolution: PlatformResolution;
  containerId: string;
  services?: { project: string; containers: Record<string, string> };
  baseImage: { reference: string; id: string };
  derivedImage: { reference: string; id: string };
  installation?: RuntimeLocation;
  runtimeState?: RuntimeStateStorage;
  modelEndpoint?: {
    baseUrl: string;
    originEndpoint: string;
    gateway?: { containerId: string; image: string; volume: string };
  };
  runtimes: PreparedRuntimeImage["runtimes"];
  resources: {
    requested: { cpus: number | null; memory: string | null; storage: string | null };
    effective: { cpus: number | null; memoryBytes: number | null; storage: { enforced: false }; cpusetCpus?: string; availableCpus?: number };
  };
};

type DockerDownloadCleanup = {
  containerId: string;
  token: string;
  staging: string;
  snapshotAttempted: boolean;
  restoreStoppedState: boolean;
  user: string | undefined;
};

type DockerDownloadOutcome = { ok: true } | { ok: false; error: unknown };

export async function completeDockerDownload(
  command: DockerCommand,
  cleanup: DockerDownloadCleanup,
  outcome: DockerDownloadOutcome,
): Promise<void> {
  const failures: unknown[] = [];
  if (cleanup.snapshotAttempted) {
    try {
      await command([...dockerExecUser(cleanup.user), cleanup.containerId, EVALUATOR_NODE_EXECUTABLE, PROCESS_HELPER, "remove-snapshot", cleanup.token], {
        signal: AbortSignal.timeout(5_000),
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (cleanup.restoreStoppedState) {
    try {
      await command(["stop", "--time", "0", cleanup.containerId], { signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await rm(cleanup.staging, { recursive: true, force: true });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) {
    const errors = outcome.ok ? failures : [outcome.error, ...failures];
    throw new DockerEnvironmentError(
      "CLEANUP_FAILED",
      `Docker container ${cleanup.containerId} download cleanup failed`,
      new AggregateError(errors),
      cleanup.containerId,
    );
  }
  if (!outcome.ok) throw outcome.error;
}

export class DockerSession implements EnvironmentSession {
  readonly metadata: DockerMetadata;
  readonly runtime?: RuntimeLocation;
  readonly modelEndpoint?: ModelEndpointMapping;
  private readonly processes = new Set<ProcessHandle>();
  private readonly starting = new Set<Promise<ProcessHandle>>();
  private readonly privateNames = new Set<string>();
  private readonly gateway?: GatewayHandle;
  private processEnv: Record<string, string> = {};
  private processAborted = false;
  private disposed = false;
  private quiesced = false;
  private logsRestored = false;
  private networkFailure?: DockerEnvironmentError;
  private disposal: Promise<void> | null = null;
  constructor(
    readonly id: string,
    readonly workdir: string,
    readonly executionOutputDir: string,
    readonly validationOutputDir: string,
    private readonly dockerExecutable: string,
    private readonly command: DockerCommand,
    metadata: DockerMetadata,
    private readonly logOwners: Awaited<ReturnType<typeof captureDockerLogOwnership>>,
    private readonly releaseImageLease: () => Promise<void>,
    gateway?: GatewayHandle,
    private readonly project?: DockerComposeProject,
    private readonly resolvedWorkdir: string = workdir,
    private readonly recoverLogOwnership?: (signal: AbortSignal) => Promise<void>,
    private sharedStart?: string,
  ) {
    this.metadata = metadata;
    if (metadata.installation) this.runtime = metadata.installation;
    if (metadata.modelEndpoint) {
      this.modelEndpoint = {
        baseUrl: metadata.modelEndpoint.baseUrl,
        originEndpoint: metadata.modelEndpoint.originEndpoint,
      };
    }
    if (gateway) this.gateway = gateway;
  }
  get executionNetwork() { return this.metadata.executionNetwork; }
  private active(): void {
    if (this.disposed) throw new DockerEnvironmentError("ENV_SESSION_CLOSED", `Docker session ${this.id} is disposed`);
  }
  async start(command: CommandSpec, signal: AbortSignal): Promise<ProcessHandle> {
    if (this.quiesced) throw new Error("Session is quiesced; new work is forbidden");
    this.active();
    signal.throwIfAborted();
    const runtimeRoots = this.runtime
      ? [this.runtime.stateRoot, this.runtime.root].filter((root): root is string => root !== undefined)
      : [];
    const cwd = containerTarget(this.workdir, command.cwd, runtimeRoots).target;
    const sharedSolve = this.sharedStart !== undefined && this.metadata.materials === "public";
    if (sharedSolve) {
      for (const key of command.privateEnv ?? []) this.privateNames.add(key);
    }
    const pending = startDockerProcess(
      { dockerExecutable: this.dockerExecutable, containerId: this.id, command: this.command,
        sharedSolve },
      { ...command, cwd, env: { ...command.env, ...this.processEnv },
        ...(this.metadata.executionUsers?.[this.metadata.materials] === undefined ? {} : { user: this.metadata.executionUsers[this.metadata.materials] }) },
      signal,
    );
    this.starting.add(pending);
    let handle: ProcessHandle;
    try { handle = await pending; } finally { this.starting.delete(pending); }
    if (this.quiesced) {
      await handle.stop(PROCESS_STOP_GRACE_MS);
      throw new Error("Session quiesced while a process was starting");
    }
    this.processes.add(handle);
    void handle.done.finally(() => {
      if (signal.aborted) this.processAborted = true;
      this.processes.delete(handle);
    }).catch(() => {});
    return handle;
  }
  async upload(source: string, target: string, signal: AbortSignal): Promise<void> {
    if (this.quiesced) throw new Error("Session is quiesced; new work is forbidden");
    this.active();
    signal.throwIfAborted();
    const requested = resolve(source);
    await assertLinkFree(requested, "upload source");
    const actual = await realpath(requested);
    const privateRoot = ["/tests", "/environment", "/logs/verifier"].find(root => target === root || target.startsWith(root + "/"));
    const privateTarget = this.metadata.materials === "private" ? privateRoot : undefined;
    const writableRuntimeRoots = this.runtime?.stateRoot === undefined ? [] : [this.runtime.stateRoot];
    const destination = privateTarget
      ? { root: privateTarget, target: posix.normalize(target) }
      : containerFileTarget(this.workdir, target, writableRuntimeRoots, this.resolvedWorkdir);
    if (privateTarget && destination.target !== privateRoot && !destination.target.startsWith(privateRoot + "/"))
      throw new DockerEnvironmentError("TRANSFER_UNSAFE", "private upload escapes /tests");
    if (destination.target === this.runtime?.stateRoot)
      throw new DockerEnvironmentError("TRANSFER_UNSAFE", "runtime upload must be beneath the state root");
    await uploadDockerFile(this.command, this.id, actual, destination.target, this.metadata.executionOwner, signal,
      { privateParents: privateTarget !== undefined || destination.root === this.runtime?.stateRoot });
    signal.throwIfAborted();
  }
  async download(source: string, target: string, signal: AbortSignal): Promise<void> {
    this.active();
    signal.throwIfAborted();
    const allowed = containerFileTarget(this.workdir, source,
      this.metadata.materials === "private" ? ["/logs/verifier", "/tests"] : [this.executionOutputDir]);
    const origin = allowed.target;
    const user = this.metadata.executionUsers?.[this.metadata.materials];
    const state = JSON.parse(
      (await this.command(["inspect", this.id, "--format", "{{json .State}}"], { signal })).stdout,
    ) as { Running?: boolean; Paused?: boolean };
    if (state.Paused)
      throw new DockerEnvironmentError("ENV_CAPABILITY_UNSUPPORTED", `cannot download from paused container ${this.id}`);
    const staging = await mkdtemp(join(tmpdir(), "arsi-evaluator-docker-download-"));
    const payload = join(staging, "payload");
    const token = randomUUID();
    let snapshotAttempted = false;
    let restoreStoppedState = false;
    let outcome: DockerDownloadOutcome = { ok: true };
    try {
      if (state.Running !== true) {
        restoreStoppedState = true;
        await this.project?.enterMaintenance(signal);
        await this.startMaintenance(signal);
      }
      snapshotAttempted = true;
      await this.command([...dockerExecUser(user), this.id, EVALUATOR_NODE_EXECUTABLE, PROCESS_HELPER, "snapshot", token, allowed.root, origin], {
        signal,
        maxBuffer: 8 * 1024 * 1024,
      });
      await this.command(["cp", `${this.id}:/opt/evaluator/downloads/${token}/payload`, payload], {
        signal,
        maxBuffer: 8 * 1024 * 1024,
      });
      await assertLinkFree(payload, "download source");
      signal.throwIfAborted();
      const destination = resolve(target);
      await mkdir(dirname(destination), { recursive: true });
      await cp(payload, destination, { recursive: true, dereference: true, force: true });
      signal.throwIfAborted();
    } catch (error) {
      outcome = { ok: false, error };
    }
    await completeDockerDownload(
      this.command,
      { containerId: this.id, token, staging, snapshotAttempted, restoreStoppedState: restoreStoppedState && !this.networkFailure, user },
      outcome,
    );
  }
  async exportState(spec: TransferSpec, target: string, signal: AbortSignal): Promise<TransferArtifact> {
    this.active();
    signal.throwIfAborted();
    if (spec.kind === "artifacts" && spec.services) {
      validateTransferSpec(spec, this.workdir);
      if (!this.project) throw new Error("Service artifacts require a multi-container environment");
    }
    const state = JSON.parse(
      (await this.command(["inspect", this.id, "--format", "{{json .State}}"], { signal })).stdout,
    ) as { Running?: boolean; Paused?: boolean };
    if (state.Paused)
      throw new DockerEnvironmentError("ENV_CAPABILITY_UNSUPPORTED", `cannot export from paused container ${this.id}`);
    const restoreStoppedState = state.Running !== true;
    let exportFailure: unknown;
    try {
      // As with download(), restart the managed idle process for the snapshot;
      // solver exec processes are not restarted with the container.
      if (restoreStoppedState) {
        await this.project?.enterMaintenance(signal);
        await this.startMaintenance(signal);
      }
      if (spec.kind === "git-patch")
        return await exportGitPatch({ id: this.id, workdir: this.workdir, command: this.command,
          user: this.metadata.executionUsers?.public }, spec, target, signal);
      const missing = spec.kind === "artifacts" && spec.services && this.project
        ? await this.project.snapshotArtifacts(this.id, spec, signal) : [];
      return await exportWorkspace({ id: this.id, workdir: this.workdir, command: this.command }, spec, target, signal, missing);
    } catch (error) {
      exportFailure = error;
      throw error;
    } finally {
      if (restoreStoppedState && !this.networkFailure) {
        try {
          await this.command(["stop", "--time", "0", this.id], { signal: AbortSignal.timeout(5_000) });
        } catch (error) {
          throw new DockerEnvironmentError(
            "CLEANUP_FAILED",
            `failed to restore stopped state after workspace export from ${this.id}`,
            new AggregateError(exportFailure === undefined ? [error] : [exportFailure, error]),
            this.id,
          );
        }
      }
    }
  }
  async restoreState(artifact: TransferArtifact, signal: AbortSignal): Promise<void> {
    if (this.quiesced) throw new Error("Session is quiesced; new work is forbidden");
    this.active();
    if (artifact.spec.kind === "git-patch")
      return await restoreGitPatch({ id: this.id, workdir: this.workdir, command: this.command,
        user: this.metadata.executionUsers?.private }, artifact, this.metadata.executionOwner, signal);
    return await restoreWorkspace({ id: this.id, workdir: this.workdir, command: this.command }, artifact, this.metadata.executionOwner, signal);
  }
  async enterPrivateAccess(network: EnvironmentSpec["network"], signal: AbortSignal): Promise<void> {
    await this.transitionAccess("private", network, signal);
  }
  private async transitionAccess(materials: "public" | "private", network: EnvironmentSpec["network"], signal: AbortSignal): Promise<void> {
    this.active();
    validateNetworkPolicy(network);
    const shared = materials === "private" && this.sharedStart !== undefined;
    if (shared) {
      if (this.metadata.materials !== "public" || this.quiesced)
        throw new DockerEnvironmentError("ENV_CAPABILITY_UNSUPPORTED", "Shared verification has already started");
      this.quiesced = true;
    }
    await Promise.allSettled(this.starting);
    signal.throwIfAborted();
    if (shared) {
      if (this.processes.size)
        throw new DockerEnvironmentError("ENV_SERVICE_STATE_LOST", "Solver handles were not released before verification");
      await this.checkNetworkOwner(signal);
      // A solver deadline can already have stopped the namespace. Preserve the
      // existing post-timeout workspace grading path, never restart a live service.
      const [running, start] = (await this.command([
        "inspect", "--format", "{{.State.Running}} {{.State.StartedAt}}", this.id,
      ], { signal })).stdout.trim().split(/\s+/u);
      if (!start || start !== this.sharedStart)
        throw new DockerEnvironmentError("ENV_SERVICE_STATE_LOST", "Shared container restarted during solve");
      if (running === "false" && this.processAborted) await this.startMaintenance(signal);
      else if (running !== "true") throw new DockerEnvironmentError("ENV_SERVICE_STATE_LOST", "Missing service namespace");
      this.metadata.restartedAfterAbort = running === "false";
      try {
        await this.command(["exec", "--interactive", "--user", "0:0", this.id,
          EVALUATOR_NODE_EXECUTABLE, PROCESS_HELPER, "verify"], {
          input: Buffer.from(JSON.stringify([...this.privateNames])), signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        throw new DockerEnvironmentError("ENV_SERVICE_STATE_LOST", "Cannot confirm shared solver cleanup", error);
      }
      this.privateNames.clear();
    } else if (this.project && network === undefined) {
      // Sidecars may measure the running main service. Stop Solver processes,
      // capture trusted hooks, and only then quiesce the namespace for export.
      await Promise.all([...this.processes].map(handle => handle.stop(PROCESS_STOP_GRACE_MS)));
      const running = (await this.command(["inspect", this.id, "--format", "{{.State.Running}}"], { signal })).stdout.trim();
      if (running !== "true" && running !== "false")
        throw new DockerEnvironmentError("ARTIFACT_COLLECTION_INCOMPLETE", `Cannot determine main container state before collection: ${this.id}`);
      if (running === "false") {
        // Timeout cancellation stops main's entire namespace. Restart only the
        // managed idle entrypoint; leave live sidecars and their evidence intact.
        await this.project.enterMaintenance(signal);
        await this.startMaintenance(signal);
      } else await this.checkNetworkOwner(signal);
    } else await this.quiesce(signal);
    this.logsRestored = false;
    if (typeof network === "object") {
      if (!this.gateway) throw new Error("Shared verifier needs a prepared gateway for allowlist; declare a separate verifier environment");
      // The gateway updates its policy and drops existing connections
      // together. Restarting it would briefly restore the solve allowlist.
      if (!shared) await this.gateway.resume(signal);
      await this.gateway.setAllowedHosts(network.allowedHosts, signal);
      if (!shared || this.metadata.restartedAfterAbort) await startModelForwarder(this.command, this.id, signal);
      this.processEnv = { ...EGRESS_PROXY_ENV };
    } else if (network === "bridge" && this.gateway) {
      await this.gateway.suspend(signal);
      await this.command(["network", "disconnect", "none", this.id], { signal });
      await this.command(["network", "connect", "bridge", this.id], { signal });
      this.processEnv = Object.fromEntries(Object.keys(EGRESS_PROXY_ENV).map(key => [key, ""]));
    } else if (this.gateway && network !== "none") {
      if (!shared) await this.gateway.resume(signal);
      if (network === "model-api") await this.gateway.setAllowedHosts([], signal);
      if (!shared || this.metadata.restartedAfterAbort) await startModelForwarder(this.command, this.id, signal);
    }
    if (network === "none") {
      const inspected = await this.command(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.id], { signal });
      const networks: unknown = JSON.parse(inspected.stdout);
      if (!networks || typeof networks !== "object" || Array.isArray(networks)) throw new Error("Invalid Docker network inventory");
      for (const name of Object.keys(networks)) {
        if (name !== "none") await this.command(["network", "disconnect", name, this.id], { signal });
      }
      await this.gateway?.suspend(signal);
    }
    this.metadata.executionOwner = await prepareDockerExecutionUser(this.command, this.id, this.metadata.executionUsers?.[materials], signal);
    this.metadata.materials = materials;
    if (network === undefined) delete this.metadata.executionNetwork;
    else this.metadata.executionNetwork = network;
    await makeDockerLogsWritable(this.command, this.id, this.logOwners, signal);
    this.quiesced = false;
  }
  async resumePublicAccess(network: EnvironmentSpec["network"], signal: AbortSignal, users?: EnvironmentSpec["executionUsers"]): Promise<void> {
    this.active();
    await this.quiesce(signal);
    // Private scripts and rewards must disappear before any network or Solver
    // process is restored. rm removes links themselves, never their targets.
    const clean = "const f=require('node:fs/promises');(async()=>{for(const p of ['/tests','/environment'])await f.rm(p,{recursive:true,force:true});for(const p of ['/logs/verifier','/logs/agent'])for(const n of await f.readdir(p))await f.rm(p+'/'+n,{recursive:true,force:true});})().catch(e=>{console.error(e);process.exit(1)});";
    await this.command(["exec", "--user", "0", this.id, EVALUATOR_NODE_EXECUTABLE, "-e", clean], { signal });
    if (typeof network === "object" || network === "model-api") {
      const inspected = await this.command(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.id], { signal });
      const networks = JSON.parse(inspected.stdout) as Record<string, unknown>;
      for (const name of Object.keys(networks)) if (name !== "none")
        await this.command(["network", "disconnect", name, this.id], { signal });
    }
    if (network === "bridge" && !this.gateway) {
      const inspected = await this.command(["inspect", "--format", "{{json .NetworkSettings.Networks}}", this.id], { signal });
      const networks = JSON.parse(inspected.stdout) as Record<string, unknown>;
      if (!networks.bridge) {
        if (networks.none) await this.command(["network", "disconnect", "none", this.id], { signal });
        await this.command(["network", "connect", "bridge", this.id], { signal });
      }
    }
    if (users === undefined) delete this.metadata.executionUsers;
    else this.metadata.executionUsers = users;
    await this.transitionAccess("public", network, signal);
    if (this.sharedStart !== undefined) {
      this.sharedStart = (await this.command(["inspect", "--format", "{{.State.StartedAt}}", this.id], { signal })).stdout.trim();
      this.processAborted = false;
    }
  }
  private async checkNetworkOwner(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.networkFailure) throw this.networkFailure;
    const failure = await this.project?.networkOwnerFailure(signal);
    if (failure) {
      this.networkFailure = failure;
      throw failure;
    }
  }

  private async startMaintenance(signal: AbortSignal): Promise<void> {
    await this.checkNetworkOwner(signal);
    try { await this.command(["start", this.id], { signal }); }
    catch (cause) {
      // The owner can exit between inspect and start. Preserve other Docker errors.
      await this.checkNetworkOwner(signal);
      throw cause;
    }
  }

  private async sealLogs(signal: AbortSignal): Promise<void> {
    if (this.logsRestored) return;
    // Stop all writers before restoring private evidence to the coordinator.
    await this.project?.enterMaintenance(signal);
    await stopDockerContainer(this.command, this.id, signal);
    try {
      await this.startMaintenance(signal);
      await restoreDockerLogOwnership(this.command, this.id, this.logOwners, signal);
    } catch (error) {
      if (!this.networkFailure || error !== this.networkFailure || !this.recoverLogOwnership) throw error;
      await this.recoverLogOwnership(signal);
    }
    this.logsRestored = true;
  }

  async quiesce(signal: AbortSignal): Promise<void> {
    this.active();
    this.quiesced = true;
    await Promise.allSettled(this.starting);
    signal.throwIfAborted();
    await Promise.all([...this.processes].map(handle => handle.stop(PROCESS_STOP_GRACE_MS)));
    await this.sealLogs(signal);
    // A recovered log mount does not make the interrupted workspace gradeable.
    if (this.networkFailure) throw this.networkFailure;
  }

  async startService(service: string, command: CommandSpec, signal: AbortSignal): Promise<ProcessHandle> {
    this.active();
    if (!this.project) throw new Error("Environment has no sidecar services");
    return this.project.start(service, command, signal);
  }

  dispose(signal: AbortSignal): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.disposal = (async () => {
      this.quiesced = true;
      const failures: unknown[] = [];
      try {
        await Promise.allSettled(this.starting);
        await Promise.all([...this.processes].map(handle => handle.stop(PROCESS_STOP_GRACE_MS).catch(() => {})));
        // A successful quiesce already restored these mounts. Do not restart
        // a namespace for cleanup when no further work has been admitted.
        await this.sealLogs(signal);
      } catch (error) { failures.push(error); }
      // The task's mount keeps the socket volume in use even after the gateway
      // stops. Remove the task first, sharing the caller's cleanup budget.
      try { await (this.project ? this.project.dispose(signal) : removeDockerContainer(this.command, this.id, signal)); }
      catch (error) { failures.push(error); }
      try { await this.gateway?.dispose(signal); }
      catch (error) { failures.push(error); }
      try { await this.releaseImageLease(); }
      catch (error) { failures.push(error); }
      if (failures.length > 0) throw new DockerEnvironmentError("CLEANUP_FAILED",
        `failed to remove Docker session ${this.id}`, new AggregateError(failures));
    })();
    return this.disposal;
  }
}
