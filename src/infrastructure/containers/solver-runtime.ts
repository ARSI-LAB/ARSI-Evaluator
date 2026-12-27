import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ContainerPlatform, RuntimeInstallation, RuntimeLocation } from "../../core/contracts/environment.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { EVALUATOR_NODE_EXECUTABLE, EVALUATOR_PYTHON_PREFIX, PINNED_PYTHON_IMAGE } from "./runtime-contract.js";
import { copyRuntimeInventory, runtimeInventory } from "../runtime-installation/install.js";

const root = "/opt/evaluator-agent";
const installer = String.raw`import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { resolve, relative, isAbsolute } from "node:path";
import { npmDependencyInstall, publicNpmMirror, withNpmRegistryFallback } from "./package-mirror.mjs";
const root = process.argv[2] ?? "/opt/evaluator-agent";
const manifest = JSON.parse(await readFile(process.argv[3] ?? "/opt/evaluator/installation.json", "utf8"));
// Never inherit login or session locations from a task image. A provisioner
// may explicitly declare an installation home for tools kept with the SDK.
async function checkState() {
  const state = resolve(root, "state");
  const info = await lstat(state).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  const dirty = () => new Error("Solver image contains pre-existing attempt state");
  if (!info.isDirectory()) throw dirty();
  for (const name of await readdir(state)) {
    if (process.argv[4] !== "--probe" || !["native", "scratch"].includes(name)) throw dirty();
    const dir = resolve(state, name);
    if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw dirty();
  }
}
await checkState();
const home = await mkdtemp(resolve(process.platform === "win32" ? tmpdir() : "/tmp", "evaluator-install-"));
try {
  const isolated = {
    HOME: home, USERPROFILE: home, XDG_CACHE_HOME: resolve(home, "cache"),
    XDG_CONFIG_HOME: resolve(home, "config"), XDG_DATA_HOME: resolve(home, "data"),
    XDG_STATE_HOME: resolve(home, "state"), TMPDIR: resolve(home, "tmp"),
  };
  await Promise.all(Object.values(isolated).map(path => mkdir(path, { recursive: true })));
  // Version checks often load relative modules. Expose installed files through
  // a disposable working directory so implicit logs never enter the image.
  const probe = process.argv[4] === "--probe";
  const work = resolve(home, "work");
  if (probe) {
    await mkdir(work);
    for (const name of await readdir(root)) {
      if (name !== "state") await symlink(resolve(root, name), resolve(work, name));
    }
  }
  for (const command of manifest) {
    const expand = value => value.replaceAll("{root}", root);
    const cwd = resolve(root, command.cwd ?? ".");
    const rel = relative(root, cwd);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error("unsafe runtime cwd");
    // Probes must use the Node running this trusted installer, even when a task PATH shadows it.
    const executable = command.executable === "node" ? process.execPath : expand(command.executable);
    const args = command.args.map(expand);
    const env = { ...process.env, ...isolated, ...Object.fromEntries(Object.entries(command.env ?? {}).map(([key, value]) => [key, expand(value)])) };
    const fallback = command.executable === "npm" && npmDependencyInstall(args) && publicNpmMirror(env);
    const run = async environment => {
      const child = spawn(executable, args, { cwd: probe && command.cwd === undefined ? work : cwd, env: environment, stdio: fallback ? ["inherit", "pipe", "pipe"] : "inherit", shell: false });
      let stdout = "", stderr = "";
      child.stdout?.on("data", chunk => { process.stdout.write(chunk); stdout = (stdout + chunk).slice(-32768); });
      child.stderr?.on("data", chunk => { process.stderr.write(chunk); stderr = (stderr + chunk).slice(-32768); });
      const exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => resolve(code ?? -1));
      });
      return { exitCode, stdout, stderr };
    };
    const result = fallback
      ? await withNpmRegistryFallback(env, run, undefined, message => console.error(message))
      : await run(env);
    if (result.exitCode !== 0) throw new Error("runtime command failed: " + command.executable + " (" + result.exitCode + ")");
  }
  await checkState();
} finally {
  await rm(home, { recursive: true, force: true });
}
`;
/** Use only pinned evaluator interpreters and the solver inventory. */
export async function prepareSolverLayer(installation: RuntimeInstallation, platform: ContainerPlatform, signal: AbortSignal) {
  if (installation.dockerPlatform && installation.dockerPlatform !== platform)
    throw new EvaluatorError("ENV_ARCH_UNSUPPORTED", `Solver artifact requires ${installation.dockerPlatform}; Docker target is ${platform}`);
  const tools = installation.dockerPackages ?? [];
  if (!tools.every(tool => /^[a-z0-9][a-z0-9+.\-]*$/u.test(tool)))
    throw new TypeError("Invalid solver build package");
  const inventory = await runtimeInventory(installation, platform, signal);
  const python = installation.dockerPython ? [
    `COPY --from=evaluator_python /usr/local/bin/python3.12 ${EVALUATOR_PYTHON_PREFIX}/bin/python3.12`,
    `COPY --from=evaluator_python /usr/local/lib/libpython3.12.so.1.0 ${EVALUATOR_PYTHON_PREFIX}/lib/libpython3.12.so.1.0`,
    `COPY --from=evaluator_python /usr/local/lib/python3.12/ ${EVALUATOR_PYTHON_PREFIX}/lib/python3.12/`,
  ] : [];
  const packageMirror = await readFile(new URL("../network/package-mirror.mjs", import.meta.url), { signal });
  const installerSource = installer + "// Package mirror: " + createHash("sha256").update(packageMirror).digest("hex") + "\n";
  return {
    identity: inventory.identity,
    installer: installerSource,
    runtime: { root, stateRoot: `${root}/state`, persistent: false, identity: inventory.identity } satisfies RuntimeLocation,
    installStage: [
      ...(installation.dockerPython ? [`FROM ${PINNED_PYTHON_IMAGE} AS evaluator_python`] : []),
      ...(tools.length ? [
        "FROM evaluator_node AS solver_builder",
        `RUN apt-get update && apt-get install -y --no-install-recommends ${tools.join(" ")} && rm -rf /var/lib/apt/lists/*`,
        "FROM solver_builder AS solver_runtime",
      ] : ["FROM evaluator_node AS solver_runtime"]),
      // Native CLI builds and their version checks run before the final task image.
      ...(installation.dockerPython && inventory.commands.length ? python : []),
      `COPY inputs/ ${root}/`,
      "COPY install-runtime.mjs /opt/evaluator/install-runtime.mjs",
      "COPY package-mirror.mjs /opt/evaluator/package-mirror.mjs",
      "COPY installation.json /opt/evaluator/installation.json",
      "ARG NPM_CONFIG_REGISTRY",
      "ARG PIP_INDEX_URL",
      `RUN ${EVALUATOR_NODE_EXECUTABLE} /opt/evaluator/install-runtime.mjs && chmod -R a+rX ${root} && mkdir -p ${root}/state/native ${root}/state/scratch && chmod 1777 ${root}/state ${root}/state/native ${root}/state/scratch`,
    ].join("\n"),
    copy: [
      ...(installation.dockerPython ? [`RUN test ! -e ${EVALUATOR_PYTHON_PREFIX} && test ! -L ${EVALUATOR_PYTHON_PREFIX}`, ...python] : []),
      `COPY --from=solver_runtime ${root} ${root}`,
      "COPY --chmod=0444 install-runtime.mjs /opt/evaluator/install-runtime.mjs",
      "COPY --chmod=0444 package-mirror.mjs /opt/evaluator/package-mirror.mjs",
      "COPY --chmod=0444 probes.json /opt/evaluator/installation.json",
    ].join("\n"),
    probe: `RUN ["${EVALUATOR_NODE_EXECUTABLE}", "/opt/evaluator/install-runtime.mjs", "${root}", "/opt/evaluator/installation.json", "--probe"]`,
    async write(context: string, active: AbortSignal) {
      const inputs = join(context, "inputs");
      await mkdir(inputs);
      await copyRuntimeInventory(inventory, inputs, active);
      await Promise.all([
        writeFile(join(context, "install-runtime.mjs"), installerSource),
        writeFile(join(context, "package-mirror.mjs"), packageMirror),
        // The builder can lack shared libraries supplied by the task image.
        // Run all probes there, after COPY and USER, and only install here.
        writeFile(join(context, "installation.json"), JSON.stringify(inventory.commands)),
        writeFile(join(context, "probes.json"), JSON.stringify(inventory.probes)),
      ]);
    },
  };
}
