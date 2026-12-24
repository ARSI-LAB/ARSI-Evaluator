import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { inspectPiSdk } from "../../src/runtimes/pi/sdk-source.js";
import { deepagentsSource } from "../../src/runtimes/deepagents/source.js";
import { dshSource } from "../../src/runtimes/dsh/source.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "sdk-layout-"));
  roots.push(root);
  await mkdir(join(root, "project"));
  return root;
}
const signal = new AbortController().signal;

test("Pi and SimpleAgent accept the installed command or public SDK entry and reject unrelated package files", async () => {
  const root = await workspace();
  await mkdir(join(root, "project/dist/bundle"), { recursive: true });
  await writeFile(join(root, "project/package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent", version: "1.1.0", bin: { pi: "dist/bundle/cli.js" }, main: "./dist/index.js",
  }));
  for (const file of ["dist/index.js", "dist/bundle/cli.js", "dist/other.js"])
    await writeFile(join(root, "project", file), "throw Error('never run during inspection')");
  const pkg = await inspectPiSdk({ path: "project" }, root, {});
  expect(pkg).toMatchObject({ status: "recognized", kind: "package", version: "1.1.0" });
  for (const file of ["dist/index.js", "dist/bundle/cli.js"])
    expect(await inspectPiSdk({ path: "project/" + file }, root, {})).toEqual(pkg);
  expect(await inspectPiSdk({ path: "project/dist/other.js" }, root, {})).toMatchObject({ status: "unavailable" });
  expect(await inspectPiSdk({ path: "project/dist/index.js", build: [{ executable: "node", args: ["build.js"] }] },
    root, {})).toMatchObject({ status: "unavailable" });
});

test("DSH accepts its CLI file but keeps its package and SDK contract", async () => {
  const root = await workspace();
  await mkdir(join(root, "project/lib"));
  await writeFile(join(root, "project/lib/bin.js"), "");
  await writeFile(join(root, "project/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.1" }));
  const source = { path: "project/lib/bin.js" };
  expect(await dshSource.discover(source, root, {})).toEqual(await dshSource.discover({ path: "project" }, root, {}));
  await expect(dshSource.discover({ ...source, build: [{ executable: "node", args: ["build.js"] }] }, root, {}))
    .rejects.toThrow(/requires a source checkout/);
});

test("DeepAgents monorepo retains build scripts beside the nested package when sent to a worker", async () => {
  const root = await workspace();
  const project = join(root, "project");
  await mkdir(join(project, "libs/deepagents"), { recursive: true });
  await writeFile(join(project, "pyproject.toml"), '[project]\nname="tools"\nversion="1.0.0"');
  await writeFile(join(project, "libs/deepagents/pyproject.toml"), '[project]\nname="deepagents"\nversion="0.7.15"');
  await writeFile(join(project, "build.py"), "# supplied by user");
  const source = { path: "project", build: [{ executable: "python3", args: ["build.py"] }] };
  const result = await deepagentsSource.discover(source, root, {});
  expect(result).toMatchObject({ kind: "checkout", version: "0.7.15", path: join(result.workspace!, "libs/deepagents") });
  const input = await deepagentsSource.input({
    source, directory: root, signal, resources: undefined, network: undefined, environment: "local",
  });
  try {
    expect(input?.files.map(f => f.target)).toContain("runtime/build.py");
    expect(input?.files.map(f => f.target)).toContain("runtime/libs/deepagents/pyproject.toml");
  } finally { await input?.dispose?.(); }
});
