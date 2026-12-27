import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, test } from "vitest";

import { disposePiResources, PiResourcesError, stagePiResources, type StagedPiResources } from "../../src/runtimes/pi/resources.js";
import { disposePiRuntime, piDockerRuntime } from "../../src/runtimes/pi/runtime.js";
import { parseRunnerInput, projectRunnerInput } from "../../src/runtimes/pi/protocol.js";
import { parseSimpleAgentConfig } from "../../src/domains/harness/solvers/simpleagent.js";
import { parsePiDocument } from "../../src/runtimes/pi/assets/resources.mjs";

const fixtureResources = resolve("tests/fixtures/pi-resources");

test("staging cleanup waits for admission, is repeatable and never removes the source", async () => {
  const staging = Promise.withResolvers<StagedPiResources>();
  let released = false;
  const disposal = disposePiRuntime({ staged: staging.promise }).then(() => { released = true; });
  const staged = await stagePiResources({ path: fixtureResources }, new AbortController().signal);
  try {
    expect(released).toBe(false);
    await access(staged.resourcePath);
    staging.resolve(staged);
    await disposal;
    await disposePiResources(staging.promise);
    await expect(access(staged.root)).rejects.toMatchObject({ code: "ENOENT" });
    await access(join(fixtureResources,"extensions/demo/package.json"));
    await expect(disposePiResources(Promise.reject(new Error("stage already rolled back")))).resolves.toBeUndefined();
  } finally { await rm(staged.root, { recursive: true, force: true }); }
});

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

async function writeResources(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-resources-unit-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content, "utf8");
  }
  return root;
}

const extensionPackage = JSON.stringify({
  name: "demo-extension",
  pi: { extensions: ["./extension.js"] },
});
const extensionEntry = "export default function extension() {}\n";

async function stage(path: string, settings?: Record<string, unknown>) {
  return await stagePiResources({ path, ...(settings === undefined ? {} : { settings }) }, new AbortController().signal);
}

test("Pi Docker reuses dependencies across resource edits and rebuilds for changed dependency pins", async () => {
  const signal = new AbortController().signal;
  const lock = (pin: string) => JSON.stringify({ python: { packages: [{ kind: "required", package: "demo", module: "demo", pin }] } });
  const source = await writeResources({
    "dependencies.lock": lock("1.0.0"), "skills/demo/SKILL.md": "first", "extensions/demo/package.json": extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
  });
  async function image(buildWithResources = false) {
    const staged = await stage(source);
    roots.push(staged.root);
    return piDockerRuntime(signal, staged, buildWithResources);
  }
  const first = await image();
  expect(first.files.some(file => file.target === "resources")).toBe(false);
  expect(first.commands.some(command => command.args.includes("demo==1.0.0"))).toBe(true);
  await writeFile(join(source, "skills/demo/SKILL.md"), "second");
  await writeFile(join(source, "extensions/demo/extension.js"), "// revised");
  expect((await image()).id).toBe(first.id);
  await writeFile(join(source, "dependencies.lock"), lock("2.0.0"));
  expect((await image()).id).not.toBe(first.id);
  expect((await image(true)).files.some(file => file.target === "resources")).toBe(true);
}, 30_000);

test("stagePiResources excludes native credentials and uses the installer JSON encoding", async () => {
  const path = await writeResources({
    "extensions/demo/package.json": "\uFEFF" + extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
    "settings.json": "\uFEFF{}",
    "dependencies.lock": '\uFEFF{"python":{"packages":[]}}',
  });
  const staged = await stage(path);
  roots.push(staged.root);
  expect(staged.entries).toEqual(["extensions/demo/extension.js"]);
  expect(staged.pythonPackages).toEqual([]);
  expect(parsePiDocument(await readFile(join(staged.resourcePath, "settings.json")), "settings")).toEqual({});
  await writeFile(join(path,"extensions/demo/.credentials.json"), "mock");
  await expect(stage(path)).rejects.toThrow(/private state/);
});

test("stagePiResources stages an isolated copy and resolves entries and python dependencies", async () => {
  const staged = await stage(fixtureResources);
  roots.push(staged.root);
  expect(staged.entries).toEqual(["extensions/demo/extension.js"]);
  expect(staged.pythonPackages).toEqual(["demo-required==1.0.0", "demo-optional==2.0.0"]);
  expect(staged.pythonRequiredModules).toEqual(["demo_required"]);
  const copy = await readFile(join(staged.root,"resources","extensions/demo/package.json"), "utf8");
  expect(JSON.parse(copy).pi.extensions).toHaveLength(1);
});

test("stagePiResources keeps a missing dependencies.lock install-free", async () => {
  const root = await writeResources({
    "extensions/demo/package.json": extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
  });
  const staged = await stage(root);
  expect(staged.pythonPackages).toEqual([]);
  expect(staged.pythonRequiredModules).toEqual([]);
});

test("stagePiResources overrides settings.json in the copy and leaves the original untouched", async () => {
  const root = await writeResources({
    "settings.json": JSON.stringify({ version: 1, demo: { enabled: false } }),
    "extensions/demo/package.json": extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
  });
  const staged = await stage(root, { version: 1, demo: { enabled: true } });
  const copied = JSON.parse(await readFile(join(staged.root, "resources", "settings.json"), "utf8")) as unknown;
  expect(copied).toEqual({ version: 1, demo: { enabled: true } });
  const original = JSON.parse(await readFile(join(root, "settings.json"), "utf8")) as unknown;
  expect(original).toEqual({ version: 1, demo: { enabled: false } });
});

test("stagePiResources rejects invalid native extension packages",async()=>{
 for(const fixture of [{"extensions/not-a-package":"text"}]){
   const root=await writeResources(fixture);
   await expect(stage(root)).rejects.toMatchObject({code:"ENV_RUNTIME_INSTALL_FAILED",name:"PiResourcesError"});
 }
});
test("stagePiResources rejects traversal in native package entries",async()=>{
 const root=await writeResources({"extensions/demo/package.json":JSON.stringify({pi:{extensions:["../../escape.js"]}}),"escape.js":"export {};"});
 await expect(stage(root)).rejects.toThrow(/not a safe relative path/);
});
test("stagePiResources rejects extensions without usable pi entries", async () => {
  const noPi = await writeResources({
    "extensions/demo/package.json": JSON.stringify({ name: "demo-extension" }),
    "extensions/demo/extension.js": extensionEntry,
  });
  await expect(stage(noPi)).rejects.toThrow(/has no pi field/);

  const missingEntry = await writeResources({
    "extensions/demo/package.json": extensionPackage,
  });
  await expect(stage(missingEntry)).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
  await expect(stage(missingEntry)).rejects.toThrow(/does not exist in the resources/);
});

test("stagePiResources rejects malformed dependencies locks", async () => {
  const broken = await writeResources({
    "dependencies.lock": "{ not json",
    "extensions/demo/package.json": extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
  });
  await expect(stage(broken)).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
  await expect(stage(broken)).rejects.toThrow(/dependencies\.lock is not valid JSON/);

  const badPackages = await writeResources({
    "dependencies.lock": JSON.stringify({ python: { packages: [{ module: "x" }] } }),
    "extensions/demo/package.json": extensionPackage,
    "extensions/demo/extension.js": extensionEntry,
  });
  await expect(stage(badPackages)).rejects.toThrow(/need module, package, pin and kind/);
});

test("stagePiResources honours an aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(stagePiResources({ path: fixtureResources }, controller.signal)).rejects.toThrow();
});

function runnerInputSource(extensions?: string[]) {
  return {
    schemaVersion: 1 as const,
    key: { runId: "run", unitId: "task", attemptId: "attempt" },
    input: { id: "task", prompt: "prompt" },
    model: { name: "model", endpoint: null, provider: null, api: null },
    auth: { value: "secret", reference: null },
    workdir: "/work",
    outputDir: "/out",
    ...(extensions === undefined ? {} : { extensions }),
  };
}

test("projectRunnerInput and parseRunnerInput round-trip extensions", () => {
  const projected = projectRunnerInput(runnerInputSource(["/opt/evaluator-agent/resources/extensions/demo/extension.js"]));
  expect(projected.extensions).toEqual(["/opt/evaluator-agent/resources/extensions/demo/extension.js"]);
  const parsed = parseRunnerInput(JSON.parse(JSON.stringify(projected)) as unknown);
  expect(parsed.extensions).toEqual(["/opt/evaluator-agent/resources/extensions/demo/extension.js"]);

  const without = projectRunnerInput(runnerInputSource());
  expect(without.extensions).toBeUndefined();
  expect(parseRunnerInput(JSON.parse(JSON.stringify(without)) as unknown).extensions).toBeUndefined();
});

test("parseRunnerInput rejects invalid extensions", () => {
  expect(() => parseRunnerInput(runnerInputSource([]))).toThrow(/extensions must be a non-empty array/);
  const nonText = { ...runnerInputSource(), extensions: ["/a", 5] };
  expect(() => parseRunnerInput(nonText)).toThrow(/extensions\[1\]/);
  expect(() => parseRunnerInput(runnerInputSource(["/a", ""]))).toThrow(/extensions\[1\]/);
});

test("parseSimpleAgentConfig accepts empty, path-only and full resources configs", () => {
  expect(parseSimpleAgentConfig({})).toEqual({});
  expect(parseSimpleAgentConfig({ resources: { path: "bundles/pi" } })).toEqual({
    resources: { path: "bundles/pi" },
  });
  const settings = { version: 1, office: { enabled: true, readOnly: false } };
  const parsed = parseSimpleAgentConfig({ resources: { path: "resources", settings } });
  expect(parsed.resources?.settings).toEqual(settings);
  // The settings must be a detached copy: later mutations of the source cannot leak into the staged file.
  settings.version = 2;
  expect(parsed.resources?.settings).toEqual({ version: 1, office: { enabled: true, readOnly: false } });
});

test("parseSimpleAgentConfig rejects unknown fields and invalid values", () => {
  expect(() => parseSimpleAgentConfig({ extra: 1 })).toThrow(/unknown field extra/);
  expect(() => parseSimpleAgentConfig({ resources: { path: "" } })).toThrow(/resources\.path/);
  expect(() => parseSimpleAgentConfig({ resources: { path: "b", unexpected: true } })).toThrow(/unknown field unexpected/);
  expect(() => parseSimpleAgentConfig({ resources: { path: "b", settings: [] } })).toThrow(/resources\.settings/);
  expect(() => parseSimpleAgentConfig({ resources: "resources" })).toThrow(/simpleagent\.resources/);
});

test("Pi bundles and shell timeout policy can be configured together", () => {
  const toolPolicy = { shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 300 };
  expect(parseSimpleAgentConfig({ resources: { path: "resources" }, toolPolicy })).toEqual({
    resources: { path: "resources" }, toolPolicy,
  });
  expect(parseSimpleAgentConfig({ toolPolicy })).toEqual({ toolPolicy });
  expect(() => parseSimpleAgentConfig({ resources: { path: "resources" }, toolPolicy: {
    shellTimeoutSeconds: 120, shellMaxTimeoutSeconds: 90,
  } })).toThrow(/shellMaxTimeoutSeconds/);
});

test("PiResourcesError carries its code", () => {
  const error = new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", "detail");
  expect(error.code).toBe("ENV_RUNTIME_INSTALL_FAILED");
  expect(error.message).toBe("ENV_RUNTIME_INSTALL_FAILED: detail");
});
