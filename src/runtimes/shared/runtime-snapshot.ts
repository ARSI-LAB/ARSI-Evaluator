import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";
import { isCredentialFile } from "./resource-tree.mjs";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { snapshotFiles } from "./runtime-source.js";

function privateEntry(name: string) {
  return /^(?:\.rsi|\.npmrc\.local|jobs-token)$/iu.test(name);
}

export async function runtimePath(directory: string, path: string) {
  const absolute = resolve(directory, path);
  const stat = await lstat(absolute);
  if (!stat.isFile() && !stat.isDirectory())
    throw new TypeError("Specify an ordinary runtime file or directory, not a symbolic link");
  if (privateEntry(basename(absolute)) || stat.isFile() && isCredentialFile(absolute)) throw new TypeError("Sensitive runtime entry");
  return { path: await realpath(absolute), directory: stat.isDirectory() };
}

/** The legacy file digest was raw SHA-256. Its package digest included entry types but no modes. */
export async function runtimeDigest(path: string, signal: AbortSignal, legacy = false, nested = false): Promise<string> {
  signal.throwIfAborted();
  const info = await lstat(path);
  const hash = createHash("sha256");
  if (info.isFile()) {
    if (nested) hash.update("file");
    if (!legacy) hash.update(String(info.mode & 0o111) + "\0");
    for await (const block of createReadStream(path, { signal })) hash.update(block);
  } else if (info.isDirectory()) {
    hash.update("directory");
    for (const name of (await readdir(path)).sort())
      hash.update(JSON.stringify([name, await runtimeDigest(join(path, name), signal, legacy, true)]));
  } else throw new TypeError("Locked runtime must contain ordinary files only");
  return hash.digest("hex");
}

async function copy(source: string, target: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const info = await lstat(source);
  if (!info.isFile()) throw new TypeError("Expected an ordinary runtime file");
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  await chmod(target, info.mode & 0o777);
}

/** Only copy the executable or the Solver's validated project inventory. Never copy a launcher's parent. */
export async function snapshotRuntime(path: string, destination: string, signal: AbortSignal,
  options: { candidate?: boolean; frozen?: boolean; inventory?: () => Promise<RuntimeInstallation["files"]> } = {}) {
  const source = await runtimePath(".", path);
  const file = options.candidate ? "source" : "runtime/" + runtimeRelativePath(basename(source.path));
  const base = await realpath(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return destination;
  });
  const target = resolve(base, file);
  const inPlace = target === source.path && options.candidate;
  const rel = relative(source.path, target);
  if (!inPlace && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
    throw new TypeError("The runtime snapshot must be outside the source tree");
  const files = source.directory
    ? await (options.inventory?.() ?? snapshotFiles(source.path, signal, !!options.frozen))
    : undefined;
  if (files && !files.length) throw new TypeError("Empty runtime directory");
  signal.throwIfAborted();
  await mkdir(destination, { recursive: true, mode: 0o700 });
  // Reserve the root exclusively. A failed writer must never clean up a previous snapshot.
  const owned = options.candidate ? target : dirname(target);
  if (!inPlace) await mkdir(owned, { mode: 0o700 });
  try {
    if (files) {
      for (const { source: input, target: name } of files) {
        signal.throwIfAborted();
        const local = runtimeRelativePath(name.slice("runtime/".length));
        if (!name.startsWith("runtime/") || local.split("/").some(privateEntry) ||
            resolve(source.path, local) !== input || await realpath(input) !== input)
          throw new TypeError("Private state or symbolic link in runtime tree: " + local);
        if (!inPlace) await copy(input, join(target, local), signal);
      }
    } else await copy(source.path, target, signal);
    signal.throwIfAborted();
    return { path: await realpath(target), file: "./" + file };
  } catch (error) {
    if (!inPlace) await rm(owned, { recursive: true, force: true });
    throw error;
  }
}
