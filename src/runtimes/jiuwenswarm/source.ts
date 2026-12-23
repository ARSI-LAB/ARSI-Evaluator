import { basename, join } from "node:path";
import { projectSource } from "../shared/project-source.js";
import { findPythonProject, readProject } from "../shared/python-project.js";
import { fileInfo } from "../shared/runtime-source.js";
import { inspect } from "./assets/resources.mjs";
import { buildJiuwenswarm } from "./build.js";
import {
  JIUWENSWARM_VERSION,
  jiuwenswarmCheckoutFiles,
  jiuwenswarmCheckoutVersion,
  jiuwenswarmDependencyWheels,
} from "./runtime.js";

export const jiuwenswarmSource = projectSource({
  name: "jiuwenswarm",
  inspectResources: inspect,
  checkout: env => env.JIUWENSWARM_CHECKOUT,
  async detect(root) {
    const project = await readProject(root);
    if (project && ["jiuwenswarm", "workswarm"].includes(project.name) &&
        (await fileInfo(join(root, "jiuwenswarm/channels/process_cli/main.py")))?.isFile()) {
      return { kind: "checkout", version: project.version, path: root };
    }
  },
  local: (env, detect) => findPythonProject("jiuwenswarm-process", env, detect),
  version: jiuwenswarmCheckoutVersion,
  async inspect() {
    return { reproducibility: "limited" };
  },
  release: {
    installed: JIUWENSWARM_VERSION,
    unavailable: "runtime.version is unavailable because there is no verified release providing jiuwenswarm-process; use runtime.path or runtime.source: local",
  },
  async freezeProject({ environment, signal }, found) {
    if (environment === "local") return;
    const files = await jiuwenswarmCheckoutFiles(found.path, "runtime", signal);
    files.push(
      ...(await jiuwenswarmDependencyWheels(found.path)).map(file => ({
        source: file.source,
        target: `runtime/.evaluator-jiuwen-wheels/${basename(file.source)}`,
      })),
    );
    return { entry: "runtime", files };
  },
  build: buildJiuwenswarm,
});
