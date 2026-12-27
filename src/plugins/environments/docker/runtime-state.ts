import type { RuntimeLocation } from "../../../core/contracts/environment.js";
import { expectRecord, rejectUnknown } from "../../../core/validation/input.js";

export type DockerRuntimeState = { storage: "container" } | { storage: "tmpfs"; size: string };
export type RuntimeStateStorage = { storage: "container" } | { storage: "tmpfs"; path: string; sizeBytes: number };

const nativeState = "/opt/evaluator-agent/state/native";

function tmpfsSizeBytes(size: string): number {
  const match = /^([1-9]\d*)(KiB|MiB|GiB)$/u.exec(size);
  if (match) {
    const bytes = Number(match[1]) * 1024 ** (match[2] === "KiB" ? 1 : match[2] === "MiB" ? 2 : 3);
    if (Number.isSafeInteger(bytes)) return bytes;
  }
  throw new TypeError("docker runtimeState.size must be a positive integer followed by KiB, MiB or GiB");
}

export function parseDockerRuntimeState(value?: unknown): DockerRuntimeState {
  if (value === undefined) return { storage: "container" };
  const config = expectRecord(value, "docker runtimeState");
  rejectUnknown(config, ["storage", "size"], "docker runtimeState");
  if (config.storage === "container") {
    if (config.size !== undefined) throw new TypeError("docker runtimeState.size is only supported with tmpfs");
    return { storage: "container" };
  }
  if (config.storage !== "tmpfs") throw new TypeError("docker runtimeState.storage must be container or tmpfs");
  if (typeof config.size !== "string") throw new TypeError("docker runtimeState.size is required for tmpfs");
  tmpfsSizeBytes(config.size);
  return { storage: "tmpfs", size: config.size };
}

export function runtimeStateStorage(
  config: DockerRuntimeState, phase: "solve" | "verify", runtime: RuntimeLocation | undefined, preserve: boolean,
): RuntimeStateStorage | undefined {
  if (phase !== "solve" || !runtime || runtime.persistent) return;
  // Docker clears tmpfs on stop, including the stop before a later step reuses this session.
  if (preserve || config.storage === "container") return { storage: "container" };
  if (runtime.root !== "/opt/evaluator-agent" || runtime.stateRoot !== "/opt/evaluator-agent/state")
    throw new TypeError("docker runtimeState.tmpfs requires the private Docker solver state root");
  return { storage: "tmpfs", path: nativeState, sizeBytes: tmpfsSizeBytes(config.size) };
}

export function runtimeStateMount(state: RuntimeStateStorage | undefined): string | undefined {
  if (state?.storage !== "tmpfs") return;
  return state.path + ":rw,exec,nosuid,nodev,size=" + state.sizeBytes + ",mode=1777";
}
