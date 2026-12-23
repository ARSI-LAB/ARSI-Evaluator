import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/ray-smoke/ensure.mjs", import.meta.url));

export async function ensureManagedLocalCluster(
  signal: AbortSignal,
  log: (text: string) => void,
): Promise<void> {
  signal.throwIfAborted();
  try {
    await access(script);
  } catch (cause) {
    throw new Error("This managed local Ray playbook requires the repository checkout and scripts/ray-smoke/ensure.mjs", { cause });
  }
  log("Checking the local Ray Jobs cluster...");
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: dirname(dirname(dirname(script))),
      stdio: "inherit",
      windowsHide: true,
      signal,
      // Job resources travel in the solver archive. No shared parent mount is needed.
      env: { ...process.env, EVALUATOR_RESOURCES_DIR: "" },
    });
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) throw new Error(`Local Ray environment setup failed with exit code ${code ?? "unknown"}`);
}
