import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import { copyRuntimeInventory, runtimeInventory, runtimeSourceIdentity } from "../../infrastructure/runtime-installation/install.js";
import { recipeIdentity } from "../shared/runtime-resolver.js";
import { exactNpmVersion, fileInfo, projectCommands, readPackage, runtimeSourceFiles, unavailable } from "../shared/runtime-source.js";

export const piSdkPackage = "@earendil-works/pi-coding-agent";
const workspace = "packages/coding-agent";
const prefix = "pi-sdk";

export async function identifyPiProject(root: string, custom: boolean) {
  const pkg = await readPackage(root);
  const member = await readPackage(join(root, workspace));
  if (member?.name !== piSdkPackage && !(custom && pkg?.name === piSdkPackage)) {
    if (custom) throw unavailable("Pi", "runtime.build requires a Pi SDK package or its workspace");
    return;
  }
  if (member?.name === piSdkPackage && pkg?.name === piSdkPackage)
    throw unavailable("Pi", "ambiguous Pi SDK project, select its directory explicitly");
  if (!custom && (!(await fileInfo(join(root, "package-lock.json")))?.isFile() ||
      !(await fileInfo(join(root, workspace, "src/index.ts")))?.isFile()))
    throw unavailable("Pi", "expected a Pi workspace with package-lock.json and packages/coding-agent/src/index.ts");
  const scripts = pkg?.scripts;
  const offline = scripts && typeof scripts === "object" && "build:offline" in scripts;
  if (!custom && (!scripts || typeof scripts !== "object" || !("build" in scripts)))
    throw unavailable("Pi", "the Pi workspace requires a build script or an explicit runtime.build");
  const monorepo = member?.name === piSdkPackage;
  return {
    root, monorepo, version: exactNpmVersion(String(monorepo ? member?.version : pkg?.version), "Pi"),
    build: offline ? "build:offline" : "build",
  };
}

// Resolve both runner and SDK imports against the compiled workspace. Linking
// happens inside the managed runtime, never in the submitted checkout.
const activate = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const root = fs.realpathSync(".");
const check = (base, file) => {
  const resolved = fs.realpathSync(file);
  if (!resolved.startsWith(base + path.sep)) throw Error("Pi build output escaped its workspace");
  return resolved;
};
const project = check(root, "pi-sdk");
const source = process.argv[1] === "." ? project : check(project, path.join(project, process.argv[1]));
const scope = check(root, "node_modules/@earendil-works");
if (scope !== path.join(root, "node_modules/@earendil-works")) throw Error("Invalid SDK installation directory");
const pkg = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== process.argv[2])
  throw Error("Pi build changed the identity of its SDK");
check(source, path.join(source, "dist/index.js"));
for (const [name, directory] of [["pi-coding-agent", source], ["pi-ai", path.join(project, "packages/ai")]]) {
  if (name === "pi-ai" && (source === project || !fs.existsSync(path.join(directory, "package.json")))) continue;
  const target = path.join(scope, name);
  fs.rmSync(target, {recursive: true, force: true});
  const actual = check(root, directory);
  if (process.platform === "win32") fs.symlinkSync(actual, target, "junction");
  else fs.symlinkSync(path.relative(scope, actual), target, "dir");
}`;

export async function buildPiProject(
  base: RuntimeInstallation, stage: string, project: NonNullable<Awaited<ReturnType<typeof identifyPiProject>>>,
  build: RuntimeInstallation["commands"] | undefined, signal: AbortSignal,
) {
  const source = (await runtimeSourceFiles(project.root, prefix, signal))
    .filter(file => !/^pi-sdk\/(?:packages\/[^/]+\/)?dist\//u.test(file.target));
  const files = await runtimeInventory({ id: "pi-project", files: source, commands: [], probes: [] }, "source", signal);
  await copyRuntimeInventory(files, stage, signal);
  const payload = source.map(file => ({ ...file, source: join(stage, file.target) }));
  // Files ignored by Git must not influence the recipe on frozen workers.
  const hasModelData = payload.some(f => f.target === prefix + "/packages/ai/src/providers/data/.manifest.json");
  const current = base.files.find(f => f.target === "package.json");
  if (!current) throw unavailable("Pi", "runtime package manifest is missing");
  const manifest = JSON.parse(await readFile(current.source, "utf8"));
  manifest.arsiEvaluatorPiVersion = project.version;
  await writeFile(join(stage, current.target), JSON.stringify(manifest), { signal });
  const { localRoot: _local, ...managed } = base;
  const installation: RuntimeInstallation = {
    ...managed,
    files: [...base.files.map(f => f === current ? { ...f, source: join(stage, f.target) } : f), ...payload],
    commands: [...base.commands,
      ...projectCommands(prefix, build ?? [
        { executable: "npm", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"] },
        { executable: "npm", args: ["run", hasModelData ? project.build : "build"] },
      ]),
      { executable: "node", args: ["-e", activate, project.monorepo ? workspace : ".", project.version] },
    ],
  };
  const inventory = await runtimeInventory(installation, "source", signal);
  const locks = inventory.files.filter(f => /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|bun\.lock)$/u.test(f.target));
  return {
    installation: { ...installation, id: "pi-project:" + inventory.identity },
    artifactMode: "built-on-target" as const,
    version: project.version, identity: inventory.identity, selection: "path" as const, locked: false,
    sourceIdentity: runtimeSourceIdentity(inventory, payload.map(f => f.target), project.version),
    dependencyIdentity: fingerprintConfig(locks.map(({ target, digest }) => ({ target, digest }))),
    recipeIdentity: recipeIdentity(installation, inventory, payload, "resources"),
  };
}
