import { cpSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Managed installs and the toolbox share the same runtime files. Keep smoke
// scenarios, test plugins and experiment-specific Bundles out of the package.
const scripts = resolve(import.meta.dirname, "..");
const target = resolve(process.argv[2]);
mkdirSync(join(target, "ray-smoke"), { recursive: true });
cpSync(join(scripts, "network"), join(target, "network"), { recursive: true });
for (const file of ["Dockerfile", "compose.yaml", "jobs.yaml", "jobs-agentbundle.yaml", "ensure.mjs", "start.mjs"]) {
  cpSync(join(scripts, "ray-smoke", file), join(target, "ray-smoke", file));
}