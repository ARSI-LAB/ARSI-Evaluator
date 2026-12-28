import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const buildInputs = [
  "src",
  "plugins",
  "scripts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.build.json",
];

const generatedDirectories = new Set(["__pycache__", "node_modules", "dist", ".scratch", ".rsi"]);

async function filesAt(path, files, ignore) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) throw new Error(`Build input is a symlink: ${path}`);
  if (stat.isDirectory()) {
    for (const name of (await readdir(path)).sort()) {
      if (ignore?.(name)) continue;
      await filesAt(join(path, name), files, ignore);
    }
  } else if (stat.isFile()) {
    files.push(path);
  } else {
    throw new Error(`Unsupported build input: ${path}`);
  }
}

export async function updateFileDigest(digest, workspace, inputs, ignore) {
  const files = [];
  for (const input of inputs) await filesAt(join(workspace, input), files, ignore);
  files.sort((a, b) => a.localeCompare(b, "en"));
  for (const path of files) {
    const name = relative(workspace, path).split(sep).join("/");
    const fileDigest = createHash("sha256").update(await readFile(path)).digest("hex");
    digest.update(`${name}\0${fileDigest}\n`);
  }
}

export async function sourceFingerprint(workspace = root) {
  const digest = createHash("sha256");
  await updateFileDigest(digest, workspace, buildInputs, name => generatedDirectories.has(name) || /\.py[co]$/u.test(name));
  return `sha256:${digest.digest("hex")}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write((await sourceFingerprint()) + "\n");
}
