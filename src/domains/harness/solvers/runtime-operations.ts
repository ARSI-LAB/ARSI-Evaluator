import { resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { fingerprintConfig } from "../../../core/results/run-manifest.js";
import { expectNonEmptyString, parseProtocolOptions } from "../../../core/validation/input.js";
import { runtimeDigest, runtimePath, snapshotRuntime } from "../../../runtimes/shared/runtime-snapshot.js";
import type {
  HarnessRuntimeLock, HarnessRuntimeOperations, HarnessRuntimeRequest, RuntimeTarget,
} from "../../../core/contracts/solver-runtime.js";
import type { RuntimeSupport } from "../contracts/runtime.js";
import { solverCapabilities, solverNames, solverProfile } from "./capabilities.js";
import { solverResourceRoles } from "./resources.js";

type Config = HarnessRuntimeLock["config"];

function recipe(config: Config) {
  const {
    path: _path, source: _source, version: _version, releaseLock: _release, repository: _repository, ...rest
  } = config;
  return rest;
}

function changed(): never {
  throw new TypeError("Runtime selection changed since the original run");
}

function legacyProgram(previous: Config | undefined) {
  return previous && (previous.schemaVersion === undefined ||
    previous.state !== undefined && parseProtocolOptions(previous.state).legacyProgram === true);
}

function requested(request: RuntimeTarget<HarnessRuntimeRequest>, support: RuntimeSupport) {
  const declared = request.solver.config?.runtime;
  const value = declared === undefined && legacyProgram(request.previous) ? support.legacyDefault : declared;
  const config: Config = value === undefined ? (support.latest ? { version: "latest" } : {}) : parseProtocolOptions(value);
  if (config.path !== undefined)
    config.path = resolve(request.directory, expectNonEmptyString(config.path, "runtime.path"));
  const selector = fingerprintConfig({ name: request.solver.name, runtime: config,
    environment: request.environment, platform: request.platform ?? null });
  return { config, selector };
}

async function verifySaved(request: HarnessRuntimeRequest, config: Config, selector?: string) {
  const { previous, signal, solver } = request;
  if (!previous) return;
  if (previous.schemaVersion === undefined) {
    // Historical ARSI experiments stored the original selector and one file/tree digest.
    const legacy = fingerprintConfig({ name: solver.name, path: config.path ?? null, source: config.source ?? null });
    if (selector && (config.version !== undefined || previous.selector !== legacy)) changed();
    const path = expectNonEmptyString(previous.path, "legacy program path");
    if (await runtimeDigest(path, signal, true) !== previous.sha256)
      throw new Error("Locked executable digest mismatch");
    return { config: { ...recipe(config), path }, source: false };
  }
  if (previous.schemaVersion !== 1 || previous.solver !== solver.name ||
      (selector && previous.selector !== selector)) changed();
  const saved = parseProtocolOptions(previous.config);
  if (fingerprintConfig(recipe(saved)) !== fingerprintConfig(recipe(config))) changed();
  const identity = parseProtocolOptions(previous.identity);
  const source = previous.state !== undefined && parseProtocolOptions(previous.state).candidateSource === true;
  if (source) {
    if (fingerprintConfig(recipe(saved)) !== identity.digest) changed();
  } else if (saved.path !== undefined) {
    const path = expectNonEmptyString(saved.path, "locked runtime path");
    if (await runtimeDigest(path, signal) !== identity.digest)
      throw new Error("Locked executable digest mismatch");
  } else {
    const digest = saved.releaseLock === undefined ? undefined : fingerprintConfig(saved.releaseLock);
    if (saved.version !== identity.version || saved.version === "latest" || identity.digest !== digest) changed();
  }
  return { config: saved, source };
}

function verifyProgram(previous: Config | undefined, version: string | undefined, state: Config | undefined) {
  if (previous?.schemaVersion !== 1) return;
  const expected = parseProtocolOptions(previous.identity).version;
  if (expected !== undefined && expected !== version) changed();
  const saved = previous.state === undefined ? undefined : parseProtocolOptions(previous.state).program;
  // A source supplied only at evaluation time has no earlier installation to compare.
  if (!saved && previous.state !== undefined && parseProtocolOptions(previous.state).candidateSource === true) return;
  if (fingerprintConfig(saved ?? null) !== fingerprintConfig(state ?? null))
    throw new TypeError("The locked runtime installation changed");
}

/** The shared machinery handles snapshots and selector continuity. Discovery, validation
 * and external prerequisites come from the Solver registered on this contract. */
export function runtimeOperations(support: RuntimeSupport): HarnessRuntimeOperations {
  async function inspect(request: RuntimeTarget<HarnessRuntimeRequest>) {
    request.signal.throwIfAborted();
    const input = requested(request, support);
    const { selector } = input;
    const previous = await verifySaved(request, input.config, selector);
    const config: Config = structuredClone(previous && !previous.source ? previous.config : input.config);
    const explicit = typeof config.path === "string" ? await runtimePath(request.directory, config.path) : undefined;
    if (explicit) config.path = explicit.path;
    const resolved = await support.resolve(request, config);
    const { inspection } = resolved;
    if (inspection.status !== "recognized") throw new TypeError(inspection.diagnostic ?? "Unavailable runtime");
    if (resolved.path) {
      delete config.source;
      config.path = resolved.path;
    }
    if (previous) verifyProgram(request.previous, inspection.version, resolved.program?.state);
    const name = request.solver.name;
    const directory = explicit?.directory && (previous?.source ?? true) && config.path === explicit.path
      ? explicit.path : undefined;
    return {
      config, selector, requested: input.config,
      ...(directory && { source: { directory } }),
      inspection: { ...inspection, capabilities: solverCapabilities(name), resourceRoles: solverResourceRoles(name) },
      ...(resolved.inventory && { inventory: resolved.inventory }),
      ...(resolved.program && { program: resolved.program }),
    };
  }

  return {
    async inspect(request) {
      const { inventory: _inventory, program: _program, selector: _selector, ...result } = await inspect(request);
      return result;
    },
    async lock(request, network) {
      const { solver, signal, candidateSource, previousConfig } = request;
      let selected = await inspect(request);
      const { selector } = selected;
      if (!candidateSource && previousConfig) {
        if (previousConfig.version !== undefined && selected.config.version !== "latest" &&
            selected.config.version !== previousConfig.version) changed();
        if (selected.config.version === "latest" && !previousConfig.version)
          throw new TypeError("The prior experiment has no pinned runtime release");
      }
      if (!candidateSource && selected.config.version === "latest") {
        if (!support.latest) throw new TypeError(solver.name + " has no published runtime");
        const resolved = previousConfig ?? await support.latest(signal, await network());
        const runtime = typeof resolved === "string" ? { version: resolved } : resolved;
        if (typeof runtime.version !== "string" || runtime.version === "latest") throw new TypeError("Expected a pinned runtime release");
        selected = await inspect({ ...request, solver: { ...solver, config: { ...solver.config, runtime } } });
      }
      const { config, inspection, program } = selected;
      program?.verifyCapture?.();
      if (!candidateSource && !request.previous && typeof config.version === "string" && config.releaseLock === undefined) {
        const metadata = await support.pin?.(config.version, signal, network);
        if (metadata) config.releaseLock = metadata;
      }
      const lock: HarnessRuntimeLock = { schemaVersion: 1, solver: solver.name, selector, config, identity: {} };
      if (candidateSource) {
        if (config.path !== undefined && !selected.source) changed();
        // An explicitly declared Application baseline supplies the actual program, even when
        // the Solver normally defaults to a moving release.
        if (config.version !== undefined) lock.config = recipe(config);
        lock.state = { candidateSource: true, ...(program?.state && { program: program.state }) };
        lock.identity.digest = fingerprintConfig(recipe(config));
      } else {
        if (program?.state) lock.state = { program: program.state };
        if (support.legacyDefault && legacyProgram(request.previous))
          lock.state = { ...lock.state, legacyProgram: true };
        if (inspection.version) lock.identity.version = inspection.version;
        if (config.releaseLock !== undefined) lock.identity.digest = fingerprintConfig(config.releaseLock);
        if (typeof config.path === "string") {
          if (!request.previous)
            config.path = program?.capture ? await program.capture(request.destination, signal)
              : (await snapshotRuntime(config.path, request.destination, signal, {
                ...(selected.inventory && { inventory: selected.inventory }),
              })).path;
          lock.identity.digest = await runtimeDigest(config.path, signal);
        }
      }
      if (request.previous?.schemaVersion === 1 && fingerprintConfig(lock) !== fingerprintConfig(request.previous))
        changed();
      signal.throwIfAborted();
      return lock;
    },
    async export(request) {
      const { destination, signal, sourceDirectory } = request;
      const { config } = requested(request, support);
      const saved = await verifySaved(request, config);
      if (saved) {
        // A local launcher may be addressed by a Windows short name even though the lock stores its real path.
        if (!saved.source && typeof config.path === "string" && config.path !== saved.config.path)
          config.path = (await runtimePath(request.directory, config.path)).path;
        if (saved.source !== (sourceDirectory !== undefined) ||
            fingerprintConfig(saved.source ? recipe(saved.config) : saved.config) !==
            fingerprintConfig(saved.source ? recipe(config) : config)) changed();
      }
      const { previous: _previous, ...current } = request;
      const selected = await inspect(current);
      const { config: runtime, program, inspection } = selected;
      verifyProgram(request.previous, inspection.version, program?.state);
      if (runtime.version === "latest") throw new TypeError("Export requires a pinned version");
      if (typeof runtime.version === "string" && !runtime.releaseLock && await support.requiresLock?.(runtime.version, signal))
        throw new TypeError("Export requires runtime.releaseLock. Call lockHarnessRuntime first.");
      if (sourceDirectory && selected.source?.directory !== await realpath(sourceDirectory)) changed();
      if (program?.export) return program.export(destination, signal);
      if (typeof runtime.path !== "string") return Object.keys(runtime).length ? { runtime } : {};
      const copy = await snapshotRuntime(runtime.path, destination, signal, {
        candidate: sourceDirectory !== undefined, frozen: !!saved && !saved.source,
        ...(selected.inventory && (!saved || saved.source) && { inventory: selected.inventory }),
      });
      const digest = await runtimeDigest(copy.path, signal);
      if (!sourceDirectory && request.previous?.schemaVersion === 1 &&
          digest !== parseProtocolOptions(request.previous.identity).digest)
        throw new Error("Exported runtime digest mismatch");
      return { runtime: { ...runtime, path: copy.file }, files: [{ path: copy.file, digest }],
        ...(program?.requirements && { requirements: program.requirements }) };
    },
  };
}

export function embeddedRuntime(kind: "remote" | "builtin", validate?: (request: HarnessRuntimeRequest) => void): HarnessRuntimeOperations {
  return runtimeOperations({
    async resolve(request, config) {
      validate?.(request);
      const { solver } = request;
      if (request.candidateSource || Object.keys(config).length || solver.config?.runtime !== undefined)
        throw new TypeError(solver.name + " does not accept runtime configuration");
      return { inspection: { harness: solver.name, source: "default", kind, status: "recognized" } };
    },
  });
}

/** Replace only the program selection when the application supplies an authorized source tree. */
export function bindHarnessSource(config: Config, directory: string): Config {
  return { ...recipe(config), path: directory };
}

/** Preserve independent build, platform, distribution and dependency facts, including during source search. */
export function fixedHarnessRuntimeIdentity(provenance: Config, candidateSource: boolean): Config {
  const fixed = { ...provenance };
  if (typeof fixed.harness === "string" && solverNames.includes(fixed.harness))
    solverProfile(fixed.harness).normalizeRuntimeIdentity?.(fixed);
  delete fixed.solverResourceContent;
  delete fixed.solverSkillCount;
  delete fixed.installation;
  if (candidateSource) {
    delete fixed.runtimeContent;
    delete fixed.runtimeSourceContent;
    delete fixed.runtimeArtifactContent;
  }
  return fixed;
}
