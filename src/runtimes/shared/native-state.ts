import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import { cliOutput, RuntimeError } from "./runtime-process.js";

type StateOptions = { configured?: string; identity?: string };

function executionUid(metadata: EnvironmentSession["metadata"]) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return;
  const owner = metadata.executionOwner;
  if (!owner || typeof owner !== "object" || Array.isArray(owner)) return;
  if (typeof owner.uid === "number" && Number.isSafeInteger(owner.uid) && owner.uid >= 0) return owner.uid;
}

// Native CLI launchers create the home themselves before staging credentials.
// Keep temporary files and potentially large caches off the optional native tmpfs.
export function nativeState(root: string, local: boolean, metadata: EnvironmentSession["metadata"],
  { configured, identity }: StateOptions = {}) {
  const path = local ? join : posix.join;
  // One container can switch agent.user between steps. Only the same Unix
  // user may reopen a prepared home and its matching on-disk scratch tree.
  const uid = local ? undefined : executionUid(metadata);
  const id = "attempt-" + (uid === undefined ? "" : uid + "-") + (identity?.slice(0, 24) ?? randomUUID());
  const state = configured ?? path(local ? root : path(root, "native"), id);
  const disk = local ? state : path(root, "scratch", id);
  const tmp = path(disk, "tmp");
  return {
    state,
    env: {
      HOME: state, USERPROFILE: state,
      XDG_CONFIG_HOME: path(state, "config"), XDG_DATA_HOME: path(state, "data"),
      XDG_CACHE_HOME: path(disk, "cache"), XDG_STATE_HOME: path(disk, "state"),
      TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    },
  };
}

export async function createPrivateState(session: Pick<EnvironmentSession, "runtime" | "start" | "metadata">, signal: AbortSignal,
  options: StateOptions = {}) {
  signal.throwIfAborted();
  const runtime = session.runtime;
  const root = runtime?.stateRoot;
  if (!runtime || !root) throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "Missing writable runtime state directory");
  if (!runtime.persistent) {
    const result = nativeState(root, false, session.metadata, options);
    const { state, env } = result;
    // Run as the task user. No host access, chown, or writable installation is needed.
    await cliOutput(session.start.bind(session), {
      executable: "node",
      args: ["-e", `
        const fs = require("node:fs");
        for (const dir of process.argv.slice(1)) {
          try { fs.mkdirSync(dir, { mode: 0o700 }); }
          catch (error) {
            if (error.code !== "EEXIST") throw error;
            const info = fs.lstatSync(dir);
            if (!info.isDirectory() || info.uid !== process.getuid()) throw Error("Invalid private state: " + dir);
          }
        }`, state, posix.dirname(env.TMPDIR), env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.TMPDIR],
      cwd: runtime.root, env: {}, inheritEnv: false, input: null,
    }, signal);
    return { ...result, release: async () => {} };
  }
  const { configured } = options;
  if (configured === undefined) await mkdir(root, { recursive: true });
  const state = configured ?? await mkdtemp(join(root, "attempt-"));
  const release = async () => {
    if (configured === undefined) await rm(state, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    const { env } = nativeState(root, true, session.metadata, { configured: state });
    for (const directory of [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.TMPDIR])
      await mkdir(directory, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    return { state, env, release };
  } catch (error) {
    await release();
    throw error;
  }
}
