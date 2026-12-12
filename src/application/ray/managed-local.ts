import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { access, lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const base = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(base, existsSync(join(base, "src/cli.ts")) ? "scripts" : "deployment", "ray-smoke/ensure.mjs");
const builtInPlaybook = join(base, "playbook");
const builtInBundles = join(base, "deployment/bundles");

export function resolveManagedLocalBundlePath(configDirectory: string, configuredPath: string): string {
  if (!/^\.\/bundles\/[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(configuredPath)) {
    throw new Error("Managed local Ray AgentBundle path must be ./bundles/<bundle-name> relative to the playbook");
  }
  // Bundles are mounted at the same path in Jobs regardless of their host location.
  const location = relative(builtInPlaybook, resolve(configDirectory));
  const builtin = location === "" || (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`));
  return builtin ? join(builtInBundles, basename(configuredPath)) : resolve(configDirectory, configuredPath);
}

export async function ensureManagedLocalCluster(
  signal: AbortSignal,
  log: (text: string) => void,
  bundlePath?: string,
): Promise<void> {
  signal.throwIfAborted();
  try {
    await access(script);
  } catch (cause) {
    throw new Error("Local Ray deployment is incomplete. Reinstall Evaluator or rebuild the checkout.", { cause });
  }
  if (bundlePath !== undefined) {
    try {
      const [directory, bundle] = await Promise.all([lstat(dirname(bundlePath)), lstat(bundlePath)]);
      if (!directory.isDirectory() || directory.isSymbolicLink() || !bundle.isDirectory() || bundle.isSymbolicLink()) {
        throw new Error("Bundle and its parent must be regular directories");
      }
      await access(join(bundlePath, "bundle.yaml"));
    } catch (cause) {
      throw new Error(`Managed local Ray AgentBundle is missing or invalid: ${bundlePath}`, { cause });
    }
  }
  log("Checking the local Ray Jobs cluster...");
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: dirname(dirname(dirname(script))),
      stdio: "inherit",
      windowsHide: true,
      signal,
      env: { ...process.env, EVALUATOR_BUNDLE_DIR: bundlePath === undefined ? "" : dirname(bundlePath) },
    });
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) throw new Error(`Local Ray environment setup failed with exit code ${code ?? "unknown"}`);
}
