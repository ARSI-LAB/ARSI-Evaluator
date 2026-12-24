import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  copyRuntimeInventory,
  runtimeInventory,
  runRuntimeCommand,
} from "../../infrastructure/runtime-installation/install.js";
import { latestNpm, wantsLatest } from "../shared/latest.js";
import { projectFiles, projectSource } from "../shared/project-source.js";
import type { Project } from "../shared/project-build.js";
import { fileInfo, packageRoot, readPackage, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";
import { inspect } from "./assets/resources.mjs";
import { buildDsh } from "./build.js";
import { localDshMedia, selectLocalDsh } from "./local-runtime.js";
import { DSH_VERSION, describeDshRuntime } from "./runtime.js";

async function detect(root: string): Promise<Project | undefined> {
  if ((await fileInfo(root))?.isFile()) {
    const pkg = await packageRoot(root, "@deepseek-ai/dsh");
    if (!pkg || root !== join(pkg, "lib/bin.js")) return;
    return detect(pkg);
  }
  const manifest = await readPackage(root);
  if (
    manifest?.name === "@deepseek-ai/dsh" &&
    typeof manifest.version === "string" &&
    (await fileInfo(join(root, "lib/bin.js")))?.isFile()
  )
    return { kind: "package", version: manifest.version, path: root };
  if (!(await fileInfo(join(root, "pnpm-lock.yaml")))?.isFile()) return undefined;
  const workspace = await readPackage(join(root, "apps/cli"));
  if (workspace?.name === "@deepseek-ai/dsh" && typeof workspace.version === "string")
    return { kind: "checkout", version: workspace.version, path: root };
}

export const dshSource = projectSource({
  name: "dsh",
  inspectResources: inspect,
  checkout: env => env.DSH_BIN === undefined ? env.DSH_CHECKOUT : undefined,
  detect,
  async local(env, detect) {
    const { entry } = await selectLocalDsh(env);
    const root = await packageRoot(entry, "@deepseek-ai/dsh");
    if (root) return detect(root);
  },
  async inspect({ source, policy, env }, project) {
    if (Object.keys(policy).length && !wantsLatest(source) &&
        (!("version" in source) || source.version !== DSH_VERSION))
      throw unavailable("dsh", "tool policy requires the validated DSH release " + DSH_VERSION);
    if (source && "source" in source && project) {
      const { diagnostic } = await localDshMedia((await selectLocalDsh(env)).entry, project.version);
      return diagnostic ? { diagnostic } : {};
    }
    return project?.kind === "checkout" && !(source && "build" in source && source.build)
      ? { preparation: "build", buildSystem: "pnpm", dependencyLock: "pnpm-lock.yaml" } : {};
  },
  release: {
    latest: (signal, network) => latestNpm("@deepseek-ai/dsh", signal, network),
    async freeze({ signal, network }, version, range) {
      const runtime = await describeDshRuntime("docker", signal, range, undefined, network, version);
      return {
        input: {
          entry: "runtime",
          files: runtime.installation.files
            .filter(file => ["package.json", "package-lock.json"].includes(file.target))
            .map(file => ({ ...file, target: "runtime/" + file.target })),
          async dispose() {
            if (runtime.directory) await rm(runtime.directory, { recursive: true, force: true });
          },
        },
      };
    },
  },
  async freezeProject({ signal, network }, found) {
    if (found.kind !== "package") return projectFiles(found, signal);
    const stage = await mkdtemp(join(tmpdir(), "evaluator-dsh-package-"));
    const dispose = () => rm(stage, { recursive: true, force: true });
    try {
      const files = await runtimeSourceFiles(found.path, "runtime", signal, "package");
      await copyRuntimeInventory(
        await runtimeInventory({ id: "dsh", files, commands: [], probes: [] }, "source", signal),
        stage,
        signal,
      );
      const root = join(stage, "runtime");
      await runRuntimeCommand(
        {
          executable: "npm",
          args: [
            "install",
            "--package-lock-only",
            "--save-prod",
            "--save-exact",
            "--omit=dev",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "@deepseek-ai/dsh-sdk-client@" + found.version,
          ],
        },
        root,
        signal,
        network,
      );
      return {
        entry: "runtime",
        files: await runtimeSourceFiles(root, "runtime", signal, "package"),
        dispose,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  },
  build: buildDsh,
});
