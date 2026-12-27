import type { Hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { InspectResources } from "./resource-tree.mjs";

const require = createRequire(import.meta.url);

function packageDirectory(specifier: string): string {
  let dir = dirname(require.resolve(specifier));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name?: unknown;
      };
      if (typeof manifest.name === "string") return dir;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot locate package.json for ${specifier}`);
    dir = parent;
  }
}

export type RuntimeFile = { source: string; target: string };

/** Custom builds may consume a complete candidate. Do not recursively add
 * ignored or unverified files to that build context. */
export async function candidateBuildFiles(
  root: string, target: string, inspect: InspectResources, signal: AbortSignal,
): Promise<RuntimeFile[]> {
  const files: RuntimeFile[] = [];
  await inspect(root, undefined, async path => {
    signal.throwIfAborted();
    files.push({ source: join(root, path), target: target + "/" + path });
  });
  return files;
}

/** Preserve the entry module's relative imports in a standalone worker. */
export async function stagingFiles(entry: URL, packages: string[] = []): Promise<RuntimeFile[]> {
  const directory = dirname(fileURLToPath(entry));
  const assets = ["install.mjs", "resources.mjs", "../../shared/resource-tree.mjs", "../../shared/stage-files.mjs"];
  const files = assets.map(file => ({
    source: join(directory, file),
    target: relative(dirname(dirname(directory)), join(directory, file)).split(sep).join("/"),
  }));
  for (const pkg of packages) files.push({
    source: await realpath(packageDirectory(pkg)),
    target: relative(dirname(dirname(directory)), join(dirname(directory), "node_modules", pkg)).split(sep).join("/"),
  });
  return files;
}

export function stagingProbe(entry: string) {
  return { executable: "node", args: ["--check", "{root}/" + entry] };
}

export async function hashRuntimeSource(hash: Hash, source: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`runtime asset contains a symlink: ${source}`);
  if (info.isDirectory()) {
    for (const name of (await readdir(source)).sort()) {
      hash.update(name);
      await hashRuntimeSource(hash, join(source, name), signal);
    }
    return;
  }
  if (!info.isFile()) throw new Error(`runtime asset is not a file: ${source}`);
  hash.update(await readFile(source, { signal }));
}
