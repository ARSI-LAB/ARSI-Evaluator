import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { githubRelease } from "../shared/latest.js";
import { projectSource } from "../shared/project-source.js";
import { findPythonProject, readProject } from "../shared/python-project.js";
import { exactNpmVersion, fileInfo, unavailable } from "../shared/runtime-source.js";
import { inspect } from "./assets/resources.mjs";
import { buildHermes } from "./build.js";
import { resolveHermesRelease } from "./runtime.js";
import { supportsHermesPolicy } from "./tool-policy.js";

export const hermesSource = projectSource({
  name: "hermes",
  inspectResources: inspect,
  checkout: env => env.HERMES_CHECKOUT,
  reuse: false,
  async detect(root) {
    const python = await readProject(root);
    if (python?.name !== "hermes-agent") return;
    for (const file of [".python-version", "pm/cli.py", "scripts/_activation.sh", "uv.lock"]) {
      if (!(await fileInfo(join(root, file)))?.isFile())
        throw unavailable("hermes", `checkout requires ${file} for PM activation`);
    }
    // Hermes uses 0.0.0 in its build metadata and records release versions in its install stamp.
    const stamp = join(root, "install-stamp.json");
    if ((await fileInfo(stamp))?.isFile()) {
      const metadata: unknown = JSON.parse(await readFile(stamp, "utf8"));
      if (
        metadata &&
        typeof metadata === "object" &&
        "baseVersion" in metadata &&
        typeof metadata.baseVersion === "string"
      )
        return { kind: "checkout", version: exactNpmVersion(metadata.baseVersion, "hermes"), path: root };
    }
    if (python.version === "0.0.0")
      throw unavailable(
        "hermes",
        "the checkout has no release version in install-stamp.json; supply a stamped release checkout",
      );
    return { kind: "checkout", version: python.version, path: root };
  },
  local: (env, detect) => findPythonProject("hermes", env, detect),
  async inspect({ policy }) {
    if (!supportsHermesPolicy(policy))
      throw unavailable("hermes", "Hermes cannot enforce the requested tool restrictions");
    return { reproducibility: "limited" };
  },
  release: {
    async latest(signal, network) {
      return (await githubRelease("NousResearch/hermes-agent", signal, network)).replace(/^v/u, "");
    },
    async freeze({ signal, network }, version) {
      const commit = await resolveHermesRelease(version, signal, network);
      return { metadata: { "hermes-commit.json": commit } };
    },
  },
  build: buildHermes,
});
