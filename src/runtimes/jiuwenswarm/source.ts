import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runtimeDigest } from "../shared/runtime-snapshot.js";
import { projectSource } from "../shared/project-source.js";
import { findPythonProject, latestPythonRelease, readProject } from "../shared/python-project.js";
import { fileInfo, unavailable } from "../shared/runtime-source.js";
import { inspect } from "./assets/resources.mjs";
import { buildJiuwenswarm, externalJiuwenswarmProcess, localJiuwenswarmProcess } from "./build.js";
import {
  validateJiuwenswarmRelease,
  jiuwenswarmCheckoutFiles,
  jiuwenswarmCheckoutVersion,
  jiuwenswarmDependencyWheels,
  resolveJiuwenswarmCommand,
  resolveJiuwenswarmPython,
} from "./runtime.js";

export const jiuwenswarmSource = projectSource({
  name: "jiuwenswarm",
  legacyDefault: { source: "local" },
  inspectResources: inspect,
  checkout: env => env.JIUWENSWARM_CHECKOUT,
  async detect(root) {
    if (/^jiuwenswarm-process(?:\.exe)?$/iu.test(basename(root)) && (await fileInfo(root))?.isFile()) {
      const prefix = dirname(dirname(root));
      const lib = join(prefix, "lib");
      const sites = process.platform === "win32" ? [join(prefix, "Lib/site-packages")]
        : (await readdir(lib)).filter(dir => /^python3\.\d+$/u.test(dir)).map(dir => join(lib, dir, "site-packages"));
      for (const site of sites) {
        if (!(await fileInfo(site))?.isDirectory()) continue;
        for (const entry of await readdir(site)) {
          const version = /^(?:workswarm|jiuwenswarm)-(.+)\.dist-info$/iu.exec(entry)?.[1];
          if (version) return { kind: "package", version, path: root };
        }
      }
      return;
    }
    const project = await readProject(root);
    if (project && ["jiuwenswarm", "workswarm"].includes(project.name) &&
        (await fileInfo(join(root, "jiuwenswarm/channels/process_cli/main.py")))?.isFile()) {
      return { kind: "checkout", version: project.version, path: root };
    }
  },
  async local(env, detect) {
    if (!env.JIUWENSWARM_BIN) {
      const checkout = await findPythonProject("jiuwenswarm-process", env, detect);
      if (checkout) return checkout;
    }
    const cli = await resolveJiuwenswarmCommand(env);
    return cli && detect(cli.command);
  },
  version: jiuwenswarmCheckoutVersion,
  async program(project, environment, signal) {
    if (project.kind === "checkout") {
      if (environment !== "local") return;
      const local = await localJiuwenswarmProcess(project.path);
      const external = await externalJiuwenswarmProcess();
      const launcher = local && await realpath(local.command);
      const requirement = "Set JIUWENSWARM_BIN to an absolute jiuwenswarm-process path in a prepared Python environment " +
        "for workswarm==" + project.version + " before local replay. The source snapshot excludes .venv.";
      const reusable = launcher && external && await realpath(external.command) === launcher;
      return {
        requirements: [requirement],
        ...(launcher && { state: {
          launcherDigest: await runtimeDigest(launcher, signal),
          pythonDigest: await runtimeDigest(await realpath(await resolveJiuwenswarmPython(launcher)), signal),
        } }),
        verifyCapture() {
          if (!reusable) throw unavailable("jiuwenswarm", requirement);
        },
      };
    }
    if (environment !== "local") throw unavailable("jiuwenswarm", "installed Python environments are local only");
    const python = await resolveJiuwenswarmPython(project.path);
    // A process launcher alone cannot recreate the interpreter and installed dependencies.
    return {
      state: { pythonDigest: await runtimeDigest(await realpath(python), signal) },
      async capture() { return project.path; },
      async export() {
        return {
          runtime: { source: "local" },
          requirements: ["Provide workswarm==" + project.version +
            " with jiuwenswarm-process and its Python interpreter on the replay host."],
        };
      },
    };
  },
  async inspect() {
    return { reproducibility: "limited" };
  },
  release: {
    latest: (signal, network) => latestPythonRelease("workswarm", signal, network),
    validate: validateJiuwenswarmRelease,
    async freeze() { return {}; },
  },
  async freezeProject({ environment, signal }, found) {
    if (environment === "local") return;
    if (found.kind !== "checkout") throw unavailable("jiuwenswarm", "installed Python environments are local only");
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
