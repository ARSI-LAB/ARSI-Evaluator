import { observeTree } from "./resource-observations.js";
import { acquireRuntimeLock } from "../../infrastructure/runtime-installation/lock.js";
import { lstat, mkdir, mkdtemp, rm, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";

import type { ModelConfig, RuntimeAuth } from "../../core/contracts/config.js";

import type { ProcessHandle } from "../../core/contracts/environment.js";
import type { PreparedSolver } from "../../domains/harness/contracts/solver.js";
import type { AttemptContext } from "../../core/contracts/component.js";
import type { SolveResult } from "../../domains/harness/contracts/result.js";
import type { PublicTask } from "../../domains/harness/contracts/task.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import type { SolverToolPolicy } from "../shared/solver-tool-policy.js";
import { RuntimeError } from "./runtime-process.js";
import type { ResourceIdentity } from "./resource-tree.mjs";
import { expectRecord } from "../../core/validation/input.js";

export function sameCandidate(expected: ResourceIdentity, actual: ResourceIdentity): void {
  if (expected.digest !== actual.digest || canonicalJson(expected.harness) !== canonicalJson(actual.harness)) {
    throw new RuntimeError("SOURCE_CHANGED", "Resource content or runtime changed");
  }
}

export function checkStagedDigest(expected: ResourceIdentity, result: unknown) {
  const evidence = expectRecord(result, "staged resources");
  if (evidence.digest !== expected.digest)
    throw new RuntimeError("SOURCE_CHANGED", "Resource content changed during staging");
  return evidence;
}

export function observedInstallation(context: AttemptContext, preparation: HarnessPreparation, candidate: ResourceIdentity,
  staged: unknown) {
  const { scope, files } = preparation.resourceObservations ?? { scope: preparation.path ? "user" : "builtin", files: [] };
  try {
    const receipt = checkStagedDigest(candidate, staged);
    observeTree(context, candidate, scope, "materialized", "yes", files);
    return receipt;
  } catch (error) {
    observeTree(context, candidate, scope, "materialized", "error", files);
    throw error;
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function customHomeDirectory(home: string): Promise<string> {
  if (!isAbsolute(home)) throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime home must be resolved to an absolute path");
  await mkdir(home, { recursive: true });
  const info = await lstat(home);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime home must be a regular directory");
  return realpath(home);
}

// A persistent runtime caches the installation, not the writable discovery tree.
// Docker already owns the lifetime of its attempt-local filesystem.
export async function attemptHome(
  root: string, local: boolean, identity: string, signal: AbortSignal, configured?: string,
) {
  signal.throwIfAborted();
  if (!local) return { state: posix.join(root, identity.slice(0, 24)), release: async () => {} };
  if (configured !== undefined) {
    const state = await customHomeDirectory(configured);
    const release = await acquireRuntimeLock(join(state, ".evaluator.lock"), signal);
    try {
      return { state: await claimPersistentState(dirname(state), state, identity), release };
    } catch (error) {
      await release();
      throw error;
    }
  }
  await mkdir(root, { recursive: true });
  const state = await mkdtemp(join(root, "attempt-"));
  return { state, release: () => rm(state, { recursive: true, force: true, maxRetries: 3 }) };
}

export async function writeHomeConfig(target: string, content: string): Promise<void> {
  const info = await lstat(target).catch(error => {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  });
  if (info && (!info.isFile() || info.isSymbolicLink()))
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime configuration target must be a regular file");
  await writeFile(target, content, { mode: 0o600 });
}

export async function claimPersistentState(stateRoot: string, state: string, identity: string): Promise<string> {
  await mkdir(state, { recursive: true });
  const info = await lstat(state);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime state directory is not a regular directory");
  const [root, actual] = await Promise.all([realpath(stateRoot), realpath(state)]);
  const relation = relative(root, actual);
  if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime state directory escaped the runtime state root");
  }
  const marker = join(actual, ".identity");
  let stored = identity;
  try {
    await writeFile(marker, identity, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    const markerInfo = await lstat(marker);
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink())
      throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "runtime state identity marker is not a regular file");
    stored = await readFile(marker, "utf8");
  }
  if (stored !== identity)
    throw new RuntimeError(
      "SOURCE_CHANGED",
      "runtime state prefix belongs to a different full identity",
    );
  return actual;
}

export type HarnessPreparation<Options extends object = object> = {
  /** Local observations stay out of installation identity and the Solver input. */
  resourceObservations?: { scope: "user" | "builtin"; files: string[] };
  network?: import("../../core/contracts/network.js").NetworkAccess | undefined;
  path: string | undefined;
  model: ModelConfig;
  auth: RuntimeAuth;
  options: {
    limits?: { maxTurns?: number };
    environmentName?: string;
  } & SolverToolPolicy & Options;
  harnessVersion: string | undefined;
};
export function preparedAttempt(
  release: () => Promise<void>,
  start: (input: PublicTask, signal: AbortSignal, context: AttemptContext) => Promise<ProcessHandle>,
  consume: (handle: ProcessHandle, context: AttemptContext, signal: AbortSignal, input: PublicTask) => Promise<SolveResult>,
  inputModalities: readonly import("../../core/contracts/task.js").InputModality[] = ["text"],
): PreparedSolver {
  const controller = new AbortController();
  let flight: Promise<SolveResult> | undefined;
  let disposed = false;
  let cleanup: Promise<void> | undefined;
  return {
    inputModalities,
    solve: (input, solveContext) => {
      if (disposed || flight)
        return Promise.reject(
          new RuntimeError("SOLVER_PROTOCOL_INVALID", "prepared attempt is already used or disposed"),
        );
      const signal = AbortSignal.any([controller.signal, solveContext.signal]);
      flight = (async () => {
        signal.throwIfAborted();
        const handle = await start(input, signal, solveContext);
        return consume(handle, solveContext, signal, input);
      })();
      return flight;
    },
    dispose: async signal => {
      disposed = true;
      controller.abort();
      const completion = (cleanup ??= (async () => {
        if (flight) await flight.catch(() => {});
        await release();
      })());
      // A cancelled cleanup stops waiting, but never unlocks a home while
      // its process may still be writing; eventual completion releases it.
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        completion.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) abort();
      });
    },
  };
}
