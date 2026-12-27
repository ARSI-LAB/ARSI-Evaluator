import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { DshSolver, parseDshConfig } from "../../src/domains/harness/solvers/dsh.js";
import { HermesSolver, parseHermesConfig } from "../../src/domains/harness/solvers/hermes.js";
import { JiuwenswarmSolver, parseJiuwenswarmConfig } from "../../src/domains/harness/solvers/jiuwenswarm.js";
import { PiSolver, parsePiConfig } from "../../src/domains/harness/solvers/pi.js";
import { defaultGraph, parseDeepagentsConfig } from "../../src/domains/harness/solvers/deepagents.js";
import { parseDifyConfig } from "../../src/domains/harness/solvers/dify.js";
import { resourcePath, solverResourceRoles } from "../../src/domains/harness/solvers/resources.js";
import { inspectResources as verifyResources } from "../../src/domains/harness/solvers/capabilities.js";
import { inspect as inspectGraph } from "../../src/runtimes/deepagents/assets/resources.mjs";

const signal = new AbortController().signal;
const adapter = { installation: async () => ({ id: "fixture", files: [], commands: [], probes: [] }) };
test.each([DshSolver, PiSolver, JiuwenswarmSolver, HermesSolver])(
  "%s prepares an unmodified runtime without requiring user resources",
  async (Solver) => {
    const solver = new Solver(
      undefined,
      { name: "fixture", api: null, provider: null, endpoint: null },
      { value: "", reference: null },
      adapter,
    );
    try {
      const provenance = await solver.provenance(signal);
      expect(provenance.harness).toBe(solver.kind);
      expect(provenance.solverResourceContent).toBeUndefined();
      expect(await solver.provenance(signal)).toEqual(provenance);
    } finally {
      await solver.dispose();
    }
  },
);
test.each([parseDshConfig, parseHermesConfig, parsePiConfig, parseJiuwenswarmConfig, parseDeepagentsConfig])(
  "%s accepts release, source and native resource configurations",
  (parse) => {
    expect(parse({})).toEqual({});
    const runtime = { path: "./source" };
    expect(parse({ runtime })).toEqual({ runtime });
    expect(parse({ runtime, resources: { path: "./custom" } })).toEqual({ runtime, path: "./custom" });
    expect(() => parse({ dify: { baseUrl: "https://example.org" } })).toThrow(/unknown field/);
    expect(() => parse({ path: "./custom" })).toThrow(/unknown field/);
  },
);
test("rejects cross-Harness options before installation", () => {
  expect(() => parsePiConfig({ dshhome: "/tmp" })).toThrow(/unknown field/);
  expect(() => parseDshConfig({ pi: {} })).toThrow(/unknown field/);
  expect(() => parseHermesConfig({ jiuwenswarmhome: "/tmp" })).toThrow(/unknown field/);
  const dify = { baseUrl: "https://dify.example", appId: "published" };
  expect(parseDifyConfig({ dify })).toEqual({ dify });
  expect(() => parseDifyConfig({ dify, resources: { path: "." } })).toThrow(/exactly one/);
  expect(() => parseDifyConfig({ dify, runtime: { path: "." } })).toThrow(/remote/);
});
test("the shipped DeepAgents default is a native graph", async () => {
  expect((await inspectGraph(await defaultGraph())).factoryModule).toBe("agent.py");
});
test.each([
  "qwencode",
  "kimicode",
  "minimaxcode",
  "opencode",
  "trae",
  "zcode",
  "codebuddy",
  "codex",
  "claudecode",
  "pi",
  "jiuwenswarm",
])("%s reports and validates standalone Skill input", (name) => {
  expect(solverResourceRoles(name)).toContainEqual(
    expect.objectContaining({ role: "skill", standalone: true }),
  );
  expect(resourcePath(name, { resources: { path: "." }, skills: "disabled" })).toBe(".");
});
test.each([DshSolver, PiSolver])("%s accepts plugin/config only but rejects active skills when disabled", async Solver => {
  const root = await mkdtemp(join(tmpdir(), "non-skill-resources-"));
  try {
    const options = { resources: { path: root }, skills: "disabled" };
    if (Solver === DshSolver) {
      await mkdir(join(root, "plugins/check"), { recursive: true });
      await writeFile(join(root, "plugins/check/package.json"), '{"name":"check"}');
      expect(parseDshConfig(options).path).toBe(root);
    } else {
      await writeFile(join(root, "settings.json"), "{}");
      expect(parsePiConfig(options).path).toBe(root);
    }
    const solver = new Solver(root, { name: "test", api: null, provider: null, endpoint: null },
      { value: "", reference: null }, adapter, { skills: "disabled" });
    try {
      expect((await solver.provenance(signal)).solverResourceContent).toBeTruthy();
      await mkdir(join(root, "skills/check"), { recursive: true });
      await writeFile(join(root, "skills/check/SKILL.md"), "Check");
      await expect(solver.provenance(signal)).rejects.toThrow(/skills: disabled/);
    } finally { await solver.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
test.each(["pi", "jiuwenswarm"])("%s installs skills without plugin packages", async (name) => {
  const root = await mkdtemp(join(tmpdir(), "native-skills-"));
  try {
    const input = join(root, "resources"),
      home = join(root, "home");
    const skill = join(input, "skills", "sample");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: sample\ndescription: Example.\n---\nUse a test.\n");
    if (name === "jiuwenswarm") {
      await mkdir(join(input, "initial-memory"));
      await writeFile(join(input, "initial-memory", "MEMORY.md"), "seed");
      for (const [path, data] of [
        ["templates/config", "models:\n  defaults:\n    timeout: 3\n"],
        ["config", "models:\n  defaults:\n    retries: 2\n"],
      ] as const) {
        await mkdir(join(input, path), { recursive: true });
        await writeFile(join(input, path, "config.yaml"), data);
      }
    }
    const { digest } = await verifyResources(input, name);
    const install = () =>
      promisify(execFile)(
        process.execPath,
        [resolve("src/runtimes", name, "assets/install.mjs"), input, home, digest],
        { env: { ...process.env, AGENT_MODEL_NAME: "test" } },
      );
    await install();
    const memory = join(home, "agent", "workspace", "memory", "MEMORY.md");
    if (name === "jiuwenswarm") {
      expect(await readFile(memory, "utf8")).toBe("seed");
      await writeFile(memory, "updated in step one");
    }
    await install();
    if (name === "jiuwenswarm") expect(await readFile(memory, "utf8")).toBe("updated in step one");
    const path = join(home, "agent", ...(name === "pi" ? [] : ["workspace"]), "skills");
    expect(await readFile(join(path, "sample", "SKILL.md"), "utf8")).toContain("Use a test");
    if (name === "jiuwenswarm") {
      expect(
        JSON.parse(await readFile(join(path, "skills_state.json"), "utf8")).installed_plugins,
      ).toHaveLength(1);
      expect(parse(await readFile(join(home, "config", "config.yaml"), "utf8")).models.defaults).toEqual({
        timeout: 3,
        retries: 2,
      });
    }
    await writeFile(join(skill, "SKILL.md"), "changed");
    await expect(install()).rejects.toThrow(/digest changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi skills change the candidate digest independently of the SDK build recipe", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-digest-"));
  const path = join(root, "skills", "test");
  const identify = async (content: string) => {
    await writeFile(join(path, "SKILL.md"), "---\nname: test\ndescription: Test.\n---\n" + content);
    const solver = new PiSolver(
      root,
      { name: "fixture", api: null, provider: null, endpoint: null },
      { value: "", reference: null },
      undefined,
      { runtime: { version: "1.1.0" } },
    );
    try {
      return await solver.provenance(signal);
    } finally {
      await solver.dispose();
    }
  };
  try {
    await mkdir(path, { recursive: true });
    const a = await identify("Check."),
      b = await identify("Verify.");
    expect(a.solverResourceContent).not.toBe(b.solverResourceContent);
    expect(a.installation).not.toBe(b.installation);
    expect(a.runtimeRecipeContent).toBeTruthy();
    expect(a.runtimeRecipeContent).toBe(b.runtimeRecipeContent);
    expect(a.runtimeDependencyContent).toBe(b.runtimeDependencyContent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
