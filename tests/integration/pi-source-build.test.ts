import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { RuntimeInstallation } from "../../src/core/contracts/environment.js";
import { prepareLocalRuntime } from "../../src/infrastructure/runtime-installation/install.js";
import { inspectPiSdk, piSdkPackage, PiSdkSelection } from "../../src/runtimes/pi/sdk-source.js";
import { parseRuntimeSource } from "../../src/runtimes/shared/runtime-source.js";
import { parsePiConfig } from "../../src/domains/harness/solvers/pi.js";
import { parseSimpleAgentConfig } from "../../src/domains/harness/solvers/simpleagent.js";

const signal = new AbortController().signal;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function checkout() {
  const root = await mkdtemp(join(tmpdir(), "pi-project-"));
  roots.push(root);
  const project = join(root, "checkout");
  const sdk = join(project, "packages/coding-agent");
  await mkdir(join(sdk, "src"), { recursive: true });
  await mkdir(join(sdk, "dist"));
  await writeFile(join(sdk, "package.json"), JSON.stringify({
    name: piSdkPackage, version: "1.1.0", main: "./dist/index.js",
  }));
  await writeFile(join(sdk, "src/index.ts"), 'module.exports = "from checkout"');
  await writeFile(join(sdk, "dist/index.js"), 'module.exports = "stale"');
  await writeFile(join(project, "build.cjs"), [
    'const fs = require("node:fs");',
    'fs.mkdirSync("packages/coding-agent/dist", {recursive:true});',
    'fs.copyFileSync("packages/coding-agent/src/index.ts", "packages/coding-agent/dist/index.js");',
  ].join("\n"));
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "example", version: "1.0.0", scripts: { build: "node build.cjs" } }));
  await writeFile(join(project, "package-lock.json"), JSON.stringify({
    name: "example", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "example", version: "1.0.0" } },
  }));
  const runner = join(root, "runner.json");
  await writeFile(runner, JSON.stringify({ dependencies: { [piSdkPackage]: "1.1.0" } }));
  const base: RuntimeInstallation = {
    id: "pi-stub", files: [{ source: runner, target: "package.json" }],
    commands: [{ executable: "node", args: ["-e", 'require("node:fs").mkdirSync("node_modules/@earendil-works/pi-coding-agent",{recursive:true})'] }],
    probes: [{ executable: "node", args: ["-e", 'require("@earendil-works/pi-coding-agent")'] }],
  };
  return { root, sdk, project, base };
}

test("Pi and SimpleAgent parse project commands only for an explicit checkout", () => {
  const build = [{ executable: "node", args: ["build.cjs"] }];
  for (const parse of [parsePiConfig, parseSimpleAgentConfig]) {
    const runtime = { path: "./workspace", build };
    expect(parse({ runtime }).runtime).toEqual(runtime);
    for (const invalid of [{ version: "latest", build }, { source: "local", build }, { ...runtime, entry: build[0] }])
      expect(() => parse({ runtime: invalid })).toThrow();
  }
});

test("Pi automatically builds the selected workspace even with an installed version match and stale dist", async () => {
  const { root, sdk, base } = await checkout();
  const source = { path: "checkout" };
  expect(await inspectPiSdk(source, root, {})).toMatchObject({
    status: "recognized", preparation: "build", buildSystem: "npm", kind: "checkout", reproducibility: "limited",
  });
  const local = new PiSdkSelection(source, root);
  try {
    const selected = await local.get(base, signal);
    expect(selected.installation.files.some(file => file.target.endsWith("dist/index.js"))).toBe(false);
    await writeFile(join(sdk, "src/index.ts"), "throw Error('unfrozen source')");
    const installed = await prepareLocalRuntime(selected.installation, join(root, "cache"), signal);
    const value = execFileSync(process.execPath, ["-e", 'process.stdout.write(require("@earendil-works/pi-coding-agent"))'],
      { cwd: installed.root, encoding: "utf8" });
    expect(value).toBe("from checkout");
    expect(await readFile(join(sdk, "dist/index.js"), "utf8")).toContain("stale");
  } finally { await local.dispose(); }
}, 30_000);

test("Pi build overrides survive staging and cannot use a published SDK as a fallback", async () => {
  const { root, project, base } = await checkout();
  const source = parseRuntimeSource({ path: "checkout", build: [{ executable: "node", args: ["build.cjs"] }] }, "project")!;
  await writeFile(join(project, "package.json"), "{}");
  const first = new PiSdkSelection(source, root);
  const broken = new PiSdkSelection({ path: "checkout", build: [{ executable: "node", args: ["--version"] }] }, root);
  const frozen = new PiSdkSelection(source, root, undefined, join(root, "frozen"));
  try {
    const original = await first.get(base, signal);
    for (const { target, source: file } of original.installation.files) {
      const path = join(root, "frozen", target);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, await readFile(file));
    }
    const next = await frozen.get(base, signal);
    expect(next.installation.commands).toEqual(original.installation.commands);
    expect(next.installation.commands.some(cmd => cmd.executable === "npm")).toBe(false);
    const missing = await broken.get(base, signal);
    expect(missing.recipeIdentity).not.toBe(original.recipeIdentity);
    await expect(prepareLocalRuntime(missing.installation, join(root, "cache"), signal)).rejects.toThrow(/index\.js|ENOENT/u);
    await prepareLocalRuntime(next.installation, join(root, "cache"), signal);
  } finally { await Promise.all([first.dispose(), broken.dispose(), frozen.dispose()]); }
}, 30_000);
