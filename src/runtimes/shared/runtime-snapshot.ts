import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";
import { isCredentialFile } from "./resource-tree.mjs";
import { runtimeSourceFiles } from "./runtime-source.js";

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
export async function snapshotRuntime(path: string, destination: string, signal: AbortSignal, candidate = false) {
  const source = await runtimePath(".", path);
  const file = candidate ? "source" : "runtime/" + runtimeRelativePath(basename(source.path));
  const target = resolve(destination, file);
  const inPlace = target === source.path && candidate;
  const rel = relative(source.path, target);
  if (!inPlace && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
    throw new TypeError("The runtime snapshot must be outside the source tree");
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (!candidate) await mkdir(join(destination, "runtime"), { mode: 0o700 });
  if (source.directory) {
    const files = await runtimeSourceFiles(source.path, "runtime", signal, "snapshot");
    if (!files.length) throw new TypeError("Empty runtime directory");
    if (!inPlace) await mkdir(target, { mode: 0o700 });
    for (const { source: input, target: name } of files) {
      const local = runtimeRelativePath(name.slice("runtime/".length));
      if (local.split("/").some(privateEntry) || resolve(source.path, local) !== input)
        throw new TypeError("Private state or symbolic link in runtime tree: " + local);
      if (!inPlace) await copy(input, join(target, local), signal);
    }
  } else await copy(source.path, target, signal);
  return { path: target, file: "./" + file };
}
