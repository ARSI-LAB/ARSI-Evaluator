import { spawn } from "node:child_process";
import { cp } from "node:fs/promises";
import { join } from "node:path";

export function copyFrom(root) {
  return (from, to) => cp(join(root, from), to, {
    recursive: true,
    filter: p => !/(?:^|[\\/])(?:\.git|node_modules|__pycache__|\.venv)$/u.test(p),
  });
}

export function runChild(command, commandArgs, env, runOptions, label) {
  return new Promise((resolve, reject) => {
    const quiet = runOptions?.quiet === true;
    const child = spawn(command, commandArgs, {
      stdio: quiet ? "ignore" : ["ignore", "pipe", "pipe"],
      env,
    });
    if (!quiet) {
      child.stdout?.on("data", (chunk) => process.stderr.write(chunk));
      child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && runOptions?.allowFailure !== true) {
        reject(new Error(`native command failed (exit ${code ?? "signal"}): ${label}`));
        return;
      }
      resolve();
    });
  });
}
