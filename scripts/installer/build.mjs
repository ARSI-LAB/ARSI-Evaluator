import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceFingerprint } from "../source-fingerprint.mjs";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
const windows = process.platform === "win32";
const bin = dirname(process.execPath);
const nodeRoot = windows ? bin : dirname(bin);
const npm = join(nodeRoot, windows ? "" : "lib", "node_modules/npm/bin/npm-cli.js");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const tools = json(join(repo, "scripts/toolchain.json"));
const hash = path => "sha256:" + createHash("sha256").update(readFileSync(path)).digest("hex");
const inputs = ["src", "scripts", "plugins", "playbook", "package.json", "package-lock.json", "pnpm-lock.yaml",
  "pnpm-workspace.yaml", "tsconfig.json", "tsconfig.build.json", "LICENSE"];
const copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

export function nodeAt(path) {
  return join(path, "node", windows ? "node.exe" : "bin/node");
}
export function verify(path) {
  if (!existsSync(join(path, "install-manifest.json"))) throw Error("Missing managed installation manifest");
  const exec = (file, args) => execFileSync(nodeAt(path), [join(path, "app/dist", file), ...args],
    { cwd: path, stdio: ["ignore", "pipe", "inherit"], timeout: 120000, encoding: "utf8" });
  // The normal launcher blocks new sessions during activation.
  exec("cli-runtime.js", ["--help"]);
  exec("cli-runtime.js", ["benchmark", "list"]);
  exec("application/check-installation.js", []);
}

export async function build(stage, candidate, live, force) {
  if (process.versions.node !== tools.node) throw Error("Wrong bootstrap Node");
  const free = statfsSync(stage);
  if (free.bavail * free.bsize < 1_500_000_000) throw Error("At least 1.5 GB free space required for installation");
  const work = join(stage, "work");
  const app = join(candidate, "app");
  const bootstrap = join(work, "scripts/network/bootstrap.mjs");
  const cache = process.env.EVALUATOR_INSTALL_CACHE_DIR ? resolve(process.env.EVALUATOR_INSTALL_CACHE_DIR) : stage;
  const env = { ...process.env, CI: "true", NODE_PATH: "", NODE_OPTIONS: "", NODE_ENV: "development",
    npm_config_cache: join(cache, "npm-cache"), pnpm_config_store_dir: join(cache, "store"),
    ...(cache === stage ? {} : { npm_config_prefer_offline: "true", pnpm_config_prefer_offline: "true" }),
    PNPM_HOME: join(stage, "pnpm-home"), XDG_CACHE_HOME: join(stage, "cache"),
    PATH: [bin, join(stage, "tools", windows ? "" : "bin"), process.env.PATH].join(delimiter) };
  const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, env, stdio: "inherit" });
  const network = (cwd, ...args) => run(cwd, bootstrap, "--", process.execPath, ...args);
  for (const file of inputs) cpSync(join(repo, file), join(work, file), {
    recursive: true, filter: path => !(file === "playbook" && basename(path) === "bundles")
      && !["node_modules", "dist", ".scratch", ".cache", ".rsi", "__pycache__", ".pnpm-store"].includes(basename(path)),
  });
  const sourceDigest = await sourceFingerprint(work, inputs);
  const evaluator = { version: json(join(work, "package.json")).version, sourceDigest,
    gitCommit: git("rev-parse", "HEAD"), dirty: !!git("status", "--porcelain", "--", ...inputs) };
  if (!force && existsSync(live)) {
    const previous = json(join(live, "install-manifest.json"));
    if (previous.evaluator.sourceDigest === sourceDigest && previous.distribution.platform === process.platform &&
        previous.distribution.arch === process.arch && previous.evaluator.gitCommit === evaluator.gitCommit &&
        previous.evaluator.dirty === evaluator.dirty) {
      try { verify(live); console.log("Verified existing installation"); return false; }
      catch { console.warn("Installed files failed verification, rebuilding."); }
    }
  }
  network(stage, npm, "pack", "pnpm@" + tools.pnpm, "--ignore-scripts", "--silent");
  const archive = join(stage, "pnpm-" + tools.pnpm + ".tgz");
  if ("sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64") !== tools.pnpmIntegrity)
    throw Error("pnpm integrity mismatch");
  const prefix = join(stage, "tools");
  run(stage, npm, "install", "-g", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", archive);
  const pnpm = join(prefix, windows ? "" : "lib", "node_modules/pnpm/bin/pnpm.mjs");
  network(work, pnpm, "install", "--frozen-lockfile");
  run(work, "scripts/check-install-dependencies.mjs");
  mkdirSync(app, { recursive: true });
  copy(nodeRoot, join(candidate, "node"));
  for (const file of ["registration.mjs", "transaction.mjs"])
    copy(join(work, "scripts/installer", file), join(candidate, "maintenance", file));
  for (const file of ["dist", "playbook", "LICENSE"]) copy(join(work, file), join(app, file));
  run(work, "scripts/installer/package-deployment.mjs", join(app, "deployment"));
  for (const file of ["package", "lock"])
    copy(join(app, "dist/runtimes/pi/runtime-" + file + ".json"), join(app, file === "package" ? "package.json" : "package-lock.json"));
  network(app, npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund");
  const sdk = realpathSync(join(work, "node_modules/agent-bundle-core"));
  for (const file of ["package.json", "dist"]) copy(join(sdk, file), join(app, "node_modules/agent-bundle-core", file));
  copy(join(work, "package.json"), join(app, "package.json"));
  const { inventory } = await import("../../src/infrastructure/provenance/inventory.mjs");
  const dependencies = { pnpmLockDigest: hash(join(work, "pnpm-lock.yaml")), npmLockDigest: hash(join(work, "package-lock.json")),
    productionDigest: inventory(join(app, "node_modules")) };
  const distribution = { platform: process.platform, arch: process.arch,
    maintenanceDigest: inventory(join(candidate, "maintenance")),
    deploymentDigest: inventory(join(app, "deployment")), packageDigest: json(join(app, "dist/package-provenance.json")).digest, assetsDigest: inventory(join(app, "playbook")) };
  writeFileSync(join(candidate, "install-manifest.json"), JSON.stringify({ owner: "arsi-evaluator", schemaVersion: 1, evaluator,
    toolchain: { node: tools.node, pnpm: tools.pnpm, npm: json(resolve(npm, "../../package.json")).version,
      nodeDigest: inventory(join(candidate, "node")) }, dependencies, distribution }, null, 2) + "\n");
}
