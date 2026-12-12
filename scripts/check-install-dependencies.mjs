import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { parse } from "yaml";
import { valid } from "semver";

const read = file => readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const tools = json("scripts/toolchain.json");
assert(valid(tools.node) && valid(tools.pnpm) && valid(tools.ray));
assert.match(tools.pnpmIntegrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
for (const platform of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win-x64"]) {
  const name = "node-v" + tools.node + "-" + platform + (platform === "win-x64" ? ".zip" : ".tar.gz");
  assert.match(tools.archives[name], /^[a-f0-9]{64}$/, name);
}
function checkImage(file, image) {
  const prefix = image.split(":")[0] + ":";
  const references = read(file).replace(/^\s*#.*$/gmu, "").match(/\b(?:node|docker|python|ubuntu):[\w.-]+(?:@[^\s"']+)?/gu) ?? [];
  const matches = references.filter(ref => ref.startsWith(prefix));
  assert(matches.length && matches.every(ref => ref === image), file + " expected " + image);
}
assert.equal(tools.nodeImage, "node:" + tools.node + "-bookworm-slim");
for (const file of ["scripts/toolbox/Dockerfile", "scripts/ray-smoke/Dockerfile", "src/infrastructure/containers/runtime-contract.ts"])
  checkImage(file, tools.nodeImage);
assert(read("scripts/ray-smoke/Dockerfile").includes("ray[default]==" + tools.ray));
assert(read("scripts/toolbox/Dockerfile").includes("pnpm@" + tools.pnpm));

for (const [image, files] of [
  [tools.dockerCliImage, ["scripts/toolbox/Dockerfile", "scripts/ray-smoke/Dockerfile"]],
  [tools.dockerDaemonImage, ["scripts/ray-smoke/compose.yaml", "scripts/network/deployment.mjs"]],
  [tools.pythonImage, ["scripts/ray-smoke/Dockerfile"]],
  [tools.ubuntuImage, ["scripts/installer/clean.Dockerfile"]],
]) {
  assert.match(image, /^(?:docker|python|ubuntu):\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?$/u);
  for (const file of files) checkImage(file, image);
}
// The temporary build snapshot contains only distribution inputs.
const workflow = ".github/workflows/install-ci.yml";
if (existsSync(workflow)) {
  const { jobs } = parse(read(workflow));
  for (const id of ["dependency-policy", "source-install-linux"]) {
    const step = jobs[id].steps.find(step => step.uses?.startsWith("actions/setup-node@"));
    assert.equal(step?.with?.["node-version"], tools.node, id + " Node version drift");
  }
}

if (existsSync(".github/workflows/environment-ci.yml")) checkImage(".github/workflows/environment-ci.yml", tools.ubuntuImage);

const fields = ["dependencies", "devDependencies", "optionalDependencies"];
function npmLock(dir, filename) {
  const pkg = json(dir + "/package.json");
  const lock = json(dir + "/" + filename);
  for (const field of fields) {
    assert.deepEqual(lock.packages[""][field] ?? {}, pkg[field] ?? {}, dir + " " + field);
    for (const [name, version] of Object.entries(pkg[field] ?? {})) {
      if (dir === "." && name === "agent-bundle-core") continue;
      assert(valid(version), name + " must be pinned");
      assert.equal(lock.packages["node_modules/" + name]?.version, version, dir + " " + name);
    }
  }
}
npmLock(".", "package-lock.json");
for (const id of readdirSync("src/runtimes")) {
  const dir = "src/runtimes/" + id + "/assets";
  if (existsSync(dir + "/package.json")) npmLock(dir, id === "dsh" ? "runtime-lock.json" : "package-lock.json");
}
for (const dir of [".", ...readdirSync("plugins").map(id => "plugins/" + id)]) {
  if (!existsSync(dir + "/package.json")) continue;
  const pkg = json(dir + "/package.json");
  assert.equal(pkg.packageManager, "pnpm@" + tools.pnpm, dir);
  assert(pkg.engines.node.includes(tools.node) || pkg.engines.node === tools.node.split(".")[0] + ".x");
  const lock = parse(read(dir + "/pnpm-lock.yaml"));
  for (const field of fields) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      const item = lock.importers["."][field]?.[name];
      assert.equal(item?.specifier, spec, dir + " " + name);
      if (name === "agent-bundle-core") {
        assert.match(spec, /^git\+https:\/\/github\.com\/ARSI-LAB\/agentbundle\.git#\d+\.\d+\.\d+&path:\/packages\/core$/);
        const resolved = lock.packages[name + "@" + item.version].resolution;
        assert.match(resolved.tarball, /^https:\/\/codeload.github.com\/ARSI-LAB\/agentbundle\/tar.gz\/[0-9a-f]{40}$/);
        assert.equal(resolved.path, "/packages/core");
        assert.match(resolved.integrity, /^sha512-/);
      } else assert(valid(spec) || (dir !== "." && name === "arsi-evaluator" && spec === "link:../.."), name);
    }
  }
}
console.log("Installation toolchain, host, plugin and Solver locks match.");
