import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectRecord } from "../../../core/validation/input.js";
import { checkout } from "./git-checkout.js";

async function fingerprint(root: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  async function walk(dir: string) {
    signal?.throwIfAborted();
    if (!(await lstat(dir)).isDirectory()) throw new TypeError("Expected a project directory");
    for (const name of (await readdir(dir)).sort()) {
      if (name.toLowerCase() === ".git") throw new TypeError("Unexpected Git metadata");
      const path = join(dir, name);
      const info = await lstat(path);
      hash.update(JSON.stringify([name, info.isDirectory(), info.mode & 0o111]));
      if (info.isDirectory()) await walk(path);
      else {
        if (!info.isFile() || info.nlink !== 1) throw new TypeError("Expected ordinary Git files");
        const file = createHash("sha256");
        for await (const chunk of createReadStream(path, { signal })) file.update(chunk);
        hash.update(file.digest());
      }
    }
    hash.update("]");
  }
  await walk(root);
  return hash.digest("hex");
}

/** Resolve once on the submitting host. Workers receive the regular runtime inventory. */
export async function resolveRuntimeProject(runtime: Record<string, unknown>, signal?: AbortSignal,
  network?: import("../../../core/contracts/network.js").NetworkSettings) {
  signal?.throwIfAborted();
  if (runtime.repository === undefined) return;
  if (["version", "source", "path"].some((key) => runtime[key] !== undefined))
    throw new TypeError("Choose one runtime source");
  const spec = expectRecord(runtime.repository, "runtime.repository");
  const cache = join(homedir(), ".cache", "arsi-evaluator", "projects");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, "incoming-"));
  try {
    const { path, commit } = await checkout(spec, stage, signal, true, network);
    const digest = await fingerprint(path, signal);
    const destination = join(cache, commit + "-" + digest);
    try {
      await rename(path, destination);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw error;
      if ((await fingerprint(destination, signal)) !== digest) throw new Error("Git project cache changed");
    }
    runtime.path = destination;
    delete runtime.repository;
    return commit;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
