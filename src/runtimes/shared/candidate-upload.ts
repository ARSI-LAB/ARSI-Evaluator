import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { InspectResources, ResourceIdentity } from "./resource-tree.mjs";
import { checkStagedDigest } from "./preparation-state.js";
import { cliOutput, RuntimeError } from "./runtime-process.js";

/** Upload only the inspected bytes. Docker cp otherwise also copies ignored files
 * and merges its source with any previous contents at the destination. */
export async function uploadCandidate(
  session: Pick<EnvironmentSession, "runtime" | "start" | "upload">, source: string | undefined, inspect: InspectResources,
  candidate: ResourceIdentity, signal: AbortSignal,
): Promise<string> {
  const runtime = session.runtime;
  if (!runtime?.stateRoot || runtime.persistent)
    throw new RuntimeError("ENV_RUNTIME_INSTALL_FAILED", "Candidate upload requires a private container state directory");
  // A multi-step attempt can re-enter preparation in the same container.
  const target = posix.join(runtime.stateRoot, "candidate-" + randomUUID());
  const run = (script: string) => cliOutput(session.start.bind(session), {
    executable: "node", args: ["-e", script, target], cwd: runtime.root, env: {}, inheritEnv: false, input: null,
  }, signal);
  signal.throwIfAborted();
  const snapshot = await mkdtemp(join(tmpdir(), "evaluator-candidate-"));
  try {
    const selected = await inspect(source, undefined, async (path, content, executable) => {
      signal.throwIfAborted();
      const file = join(snapshot, path);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, content, { flag: "wx", mode: executable ? 0o700 : 0o600, signal });
    });
    checkStagedDigest(candidate, selected);
    // Never overlay pre-existing files or follow a pre-existing directory symlink.
    await run("require('node:fs').mkdirSync(process.argv[1], {mode: 0o700})");
    await session.upload(snapshot, target, signal);
    if (process.platform === "win32") {
      // Docker on Windows adds executable bits absent from the host's digest.
      await run(`const fs = require("node:fs");
        for (const entry of fs.readdirSync(process.argv[1], {recursive: true, withFileTypes: true}))
          if (entry.isFile()) fs.chmodSync(require("node:path").join(entry.parentPath, entry.name), 0o600);`);
    }
    return target;
  } finally {
    await rm(snapshot, { recursive: true, force: true, maxRetries: 3 });
  }
}
