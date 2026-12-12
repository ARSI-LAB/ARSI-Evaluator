import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inventory } from "./inventory.mjs";
import { verifyPackageDirectory } from "./package.js";

const app = fileURLToPath(new URL("../../../", import.meta.url));
const root = join(app, "..");
const manifest = join(root, "install-manifest.json");

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid installation metadata");
  return Object.fromEntries(Object.entries(input));
}
function field(input: unknown, key: string): string {
  const value = object(input)[key];
  if (typeof value !== "string" || !value) throw Error("Missing installation metadata: " + key);
  return value;
}
function match(actual: string, record: unknown, key: string) {
  if (actual !== field(record, key)) throw Error("Installation mismatch: " + key);
}
export function installationMetadata() {
  if (!existsSync(manifest)) {
    if (basename(app) === "app" && basename(root) === "installation" && existsSync(join(root, "node")))
      throw Error("Missing managed installation manifest");
    return undefined;
  }
  const record = object(JSON.parse(readFileSync(manifest, "utf8")));
  if (record.owner !== "arsi-evaluator" || record.schemaVersion !== 1) throw Error("Invalid installation manifest");
  return { record, sourceDigest: field(record.evaluator, "sourceDigest"),
    productionDigest: field(record.dependencies, "productionDigest"), gitCommit: field(record.evaluator, "gitCommit") };
}

// Load only the helper belonging to this managed distribution. Source and
// toolbox builds have no installation manifest or launcher to remove.
export function managedUninstallTarget() {
  if (basename(app) !== "app" || basename(root) !== "installation" || existsSync(join(app, "src/cli.ts")))
    throw Error("Only an installer-managed Evaluator can uninstall itself.");
  const expected = readFileSync(manifest, "utf8");
  const data = installationMetadata();
  if (!data) throw Error("Missing managed installation manifest");
  const maintenance = join(root, "maintenance");
  if (!lstatSync(maintenance).isDirectory()) throw Error("Invalid installation maintenance directory");
  match(inventory(maintenance), data.record.distribution, "maintenanceDigest");
  return {
    directory: root,
    version: field(data.record.evaluator, "version"),
    async remove() {
      const helper: unknown = await import(pathToFileURL(join(maintenance, "registration.mjs")).href);
      if (!helper || typeof helper !== "object" || !("uninstall" in helper) || typeof helper.uninstall !== "function")
        throw Error("Missing managed uninstall helper");
      await helper.uninstall(expected);
    },
  };
}

export async function checkInstallation() {
  const data = installationMetadata();
  const version = field(JSON.parse(readFileSync(join(app, "package.json"), "utf8")), "version");
  const digest = await verifyPackageDirectory(join(app, "dist"));
  const catalog = object(JSON.parse(readFileSync(join(app, "dist/plugins/index.json"), "utf8")));
  if (!Array.isArray(catalog.plugins) || !catalog.plugins.length) throw Error("Missing plugin catalog");
  if (data) {
    const { record } = data;
    match(version, record.evaluator, "version");
    match(process.versions.node, record.toolchain, "node");
    match(process.platform, record.distribution, "platform");
    match(process.arch, record.distribution, "arch");
    match(digest, record.distribution, "packageDigest");
    const node = join(root, "node");
    if (realpathSync(process.execPath) !== realpathSync(join(node, process.platform === "win32" ? "node.exe" : "bin/node")))
      throw Error("Expected managed Node executable");
    match(inventory(join(root, "maintenance")), record.distribution, "maintenanceDigest");
    match(inventory(node), record.toolchain, "nodeDigest");
    match(inventory(join(app, "node_modules")), record.dependencies, "productionDigest");
    match(inventory(join(app, "deployment")), record.distribution, "deploymentDigest");
    match(inventory(join(app, "playbook")), record.distribution, "assetsDigest");
  }
}
