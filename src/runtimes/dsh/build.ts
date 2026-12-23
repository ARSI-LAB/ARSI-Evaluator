import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { dshRuntimeInstallation, describeDshRuntime, PNPM_VERSION } from "./runtime.js";
import { projectCommands, readPackage, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";
import type { BuildContext } from "../shared/project-build.js";

export type DshBuild = { dshEntry?: string; dshSdkBase?: string };

// DSH runs "pnpm add" from the profile after the project build has exited.
// Keep only the release's locked plugin manager in the runtime root. The
// candidate owns its own package manager, dependencies and build commands.
async function pluginManagerFiles(stage: string, signal: AbortSignal) {
  const lock = JSON.parse(await readFile(new URL("./assets/runtime-lock.json", import.meta.url), { encoding: "utf8", signal }));
  const pnpm = lock.packages["node_modules/pnpm"];
  if (pnpm?.version !== PNPM_VERSION || !pnpm.integrity || pnpm.dependencies)
    throw unavailable("dsh", "expected a locked standalone pnpm in the DSH runtime");
  const manifest = { name: "dsh-plugin-runtime", private: true, dependencies: { pnpm: PNPM_VERSION } };
  const files = [
    { target: "package.json", data: manifest },
    { target: "package-lock.json", data: {
      name: manifest.name, lockfileVersion: lock.lockfileVersion, requires: true,
      packages: { "": manifest, "node_modules/pnpm": pnpm },
    } },
  ];
  return Promise.all(files.map(async ({ target, data }) => {
    const source = join(stage, target);
    await writeFile(source, JSON.stringify(data), { signal });
    return { source, target };
  }));
}

async function dshWorkspaceSdkBase(files: RuntimeInstallation["files"]): Promise<string> {
  let sdk: string | undefined;
  for (const file of files) {
    if (
      !file.target.endsWith("/package.json") ||
      (await readPackage(dirname(file.source)))?.name !== "@deepseek-ai/dsh-sdk-client"
    )
      continue;
    if (sdk !== undefined)
      throw unavailable(
        "dsh",
        "the selected workspace contains multiple @deepseek-ai/dsh-sdk-client packages",
      );
    sdk = file.target;
  }
  if (sdk === undefined)
    throw unavailable("dsh", "the selected workspace is missing @deepseek-ai/dsh-sdk-client");
  return sdk;
}

export async function buildDsh({
  name,
  version,
  versionRange,
  candidate,
  stage,
  projectBuild,
  signal,
  network,
  frozen,
  disposeWith,
}: BuildContext) {
  const extra: DshBuild = {};
  let sourceFiles: RuntimeInstallation["files"] = [];
  let installation: RuntimeInstallation;
  if (!candidate) {
    if (frozen) installation = await dshRuntimeInstallation(signal, version, frozen);
    else {
      const dsh = await describeDshRuntime("docker", signal, versionRange, undefined, network, version);
      disposeWith(dsh.directory);
      installation = dsh.installation;
    }
    sourceFiles = installation.files.filter((file) => file.target === "package-lock.json");
    return { installation, sourceFiles, extra, locked: sourceFiles.length > 0 };
  }
  const defaults = await dshRuntimeInstallation(signal);
  const files = defaults.files.filter((file) => !["package.json", "package-lock.json"].includes(file.target));
  files.push(...await pluginManagerFiles(stage, signal));
  const root = "dsh-candidate";
  sourceFiles = await runtimeSourceFiles(candidate.path, root, signal, candidate.kind);
  files.push(...sourceFiles);
  const commands: RuntimeInstallation["commands"] = [];
  if (candidate.kind === "checkout") {
    if (projectBuild) commands.push(...projectCommands(root, projectBuild));
    else {
      const manifest = await readPackage(candidate.path);
      const tool = /^pnpm@(\d+\.\d+\.\d+)/u.exec(String(manifest?.packageManager))?.[1];
      if (!tool) throw unavailable(name, "DSH checkout must declare a pinned pnpm version");
      const command = ["exec", "--yes", "--package=pnpm@" + tool, "--", "pnpm"];
      commands.push(
        { executable: "npm", args: [...command, "install", "--frozen-lockfile"], cwd: root },
        { executable: "npm", args: [...command, "run", "build"], cwd: root },
      );
    }
    extra.dshEntry = `${root}/apps/cli/lib/bin.js`;
    extra.dshSdkBase = await dshWorkspaceSdkBase(sourceFiles);
  } else {
    // Published DSH lists the SDK as a dev dependency. The installed
    // copy needs it in production for the Evaluator's multimodal runner.
    if (frozen)
      commands.push({
        executable: "npm",
        args: ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
        cwd: root,
      });
    else
      commands.push({
        executable: "npm",
        args: [
          "install",
          "--save-prod",
          "--omit=dev",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          `@deepseek-ai/dsh-sdk-client@${version}`,
        ],
        cwd: root,
      });
    extra.dshEntry = `${root}/lib/bin.js`;
    extra.dshSdkBase = `${root}/package.json`;
  }
  installation = {
    ...defaults,
    files,
    commands: [...commands, ...defaults.commands],
    probes: [
      {
        executable: "node",
        args: ["--eval", `const fs=require('node:fs');
          fs.accessSync('node_modules/.bin/pnpm'+(process.platform==='win32'?'.cmd':''),fs.constants.X_OK);
          if(require('./node_modules/pnpm/package.json').version!==${JSON.stringify(PNPM_VERSION)})throw Error('DSH plugin pnpm version mismatch')`],
      },
      ...defaults.probes.slice(1),
      { executable: "node", args: [extra.dshEntry, "--version"] },
      { executable: "node", args: ["dsh-multimodal-runner.mjs", "--probe", extra.dshSdkBase] },
    ],
  };
  const locked = candidate.kind === "checkout"
    ? sourceFiles.some(file => file.target === `${root}/pnpm-lock.yaml`)
    : Boolean(frozen) && sourceFiles.some(file => file.target === `${root}/package-lock.json`);
  return { installation, sourceFiles, extra, locked, buildsSource: candidate.kind === "checkout" };
}
