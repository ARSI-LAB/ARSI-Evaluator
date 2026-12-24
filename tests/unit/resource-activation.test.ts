import { expect, test } from "vitest";
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveSolverResources } from "../../src/domains/harness/solvers/resolve-resources.js";
import { harnessConfiguration } from "../../src/domains/harness/configuration.js";
import { solverCapabilities } from "../../src/domains/harness/solvers/capabilities.js";

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "activation-"));
  try {
    for (const id of ["one", "two"]) {
      await mkdir(join(root, "skills", id), { recursive: true });
      await writeFile(join(root, "skills", id, "SKILL.md"), "---\nname: " + id + "\ndescription: Review\n---\nCheck " + id);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each([
  "claudecode", "codebuddy", "trae", "zcode", "kimicode", "qwencode", "minimaxcode", "opencode",
  "custom", "pi", "simpleagent", "hermes", "jiuwenswarm", "dsh", "deepagents",
])("%s only delivers selected skills and keeps the inventory for editing", async (name) =>
  fixture(async (root) => {
    const skills = ["skills/one", "skills/two"];
    const off = { "skills/one": false, "skills/two": true };
    const result = await resolveSolverResources(name, { skills, activation: off }, root);
    expect(await readdir(join(result.path!, "skills"))).toEqual(["two"]);
    expect(await readdir(result.path!)).not.toContain("activation.json");
    const inventory = result.inventoryPath!;
    expect((await readdir(join(inventory, "skills"))).sort()).toEqual(["one", "two"]);
    expect(JSON.parse(await readFile(join(inventory, "activation.json"), "utf8"))).toEqual(off);
    const again = await resolveSolverResources(name, { path: inventory }, root);
    expect(again.path).toBe(result.path);
    expect(again.inventoryPath).toBe(inventory);
    await expect(resolveSolverResources(name, { path: inventory, activation: off }, root)).rejects.toThrow(/only once/);
  }));

test("the YAML reference path handles a completely disabled tree without sending a marker", () =>
  fixture(async (root) => {
    await writeFile(join(root, "activation.json"), '{"skills/one":false,"skills/two":false}');
    const solver = { name: "claudecode", config: { resources: { path: "." } } };
    const method = harnessConfiguration.resolveReferences!;
    await method({ evaluation: { solver } } as unknown as Parameters<typeof method>[0],
      { path: join(root, "input.yaml"), env: {}, expand: (s: string) => s });
    expect(solver.config.resources).toBeUndefined();
    expect(await readdir(join(root, "skills"))).toHaveLength(2);
  }));

test("reject aliases in the marker, conflicting switches, bad values, malformed, private and linked inputs", () =>
  fixture(async (root) => {
    const resolve = (activation?: unknown) => resolveSolverResources("claudecode", { path: root, activation }, root);
    for (const entry of [{}, { "skills/one": 1 }, { "skills/missing": false }, { "skills/../one": false },
      { "skills/one": true, "skills/ONE": false }]) await expect(resolve(entry)).rejects.toThrow();
    const file = join(root, "activation.json");
    await writeFile(file, '{"skills/one":false,"skills/one":true}');
    await expect(resolve()).rejects.toThrow(/Ambiguous/);
    await writeFile(file, '{"skills/one":false}');
    await writeFile(join(root, "skills/one/SKILL.md"), "invalid");
    await expect(resolve()).rejects.toThrow();
    await link(file, join(root, "other"));
    await expect(resolve()).rejects.toThrow(/regular/);
    expect(solverCapabilities("dify").activation).toEqual([]);
    expect(solverCapabilities("codex").activation).toEqual([]);
  }));

test("a disabled MCP server cannot leak through the independent server list", () =>
  fixture(async (root) => {
    const mcpServers = [{ name: "probe", transport: "http", url: "https://example.org/mcp" }];
    for (const name of ["opencode", "pi", "claudecode"]) {
      const result = await resolveSolverResources(name, {
        mcpServers, activation: { "mcpServers/probe": false },
      }, root, { mcp: "disabled" });
      expect(result.servers).toBeUndefined();
      expect(result.path).toBeUndefined();
    }
  }));

test("an alias selects the entire extension exactly once and persists a canonical ID", () =>
  fixture(async (root) => {
    const folder = join(root, "sample");
    await mkdir(folder);
    const manifest = solverCapabilities("qwencode").manifests[0]!;
    await mkdir(join(folder, manifest, ".."), {recursive: true});
    await writeFile(join(folder, manifest), JSON.stringify({ name: "sample", version: "1.0.0" }));
    const resources = { extensions: ["sample"], skills: ["skills/one"] };
    const alias = { "extensions/sample": false };
    const result = await resolveSolverResources("qwencode", { ...resources, activation: alias }, root);
    expect(await readdir(result.path!)).toEqual(["skills"]);
    expect(JSON.parse(await readFile(join(result.inventoryPath!, "activation.json"), "utf8")))
      .toEqual({ "plugins/sample": false });
    await expect(resolveSolverResources("qwencode", {
      ...resources, activation: { ...alias, "plugins/sample": true },
    }, root)).rejects.toThrow(/Duplicate/);
    await writeFile(join(root, "activation.json"), JSON.stringify(alias));
    await expect(resolveSolverResources("qwencode", { path: root }, root)).rejects.toThrow(/canonical/);
  }));

test("selecting a server never bypasses the global access policy", () =>
  fixture(async (root) => {
    const request = {
      mcpServers: [{ name: "probe", transport: "http", url: "https://example.org/mcp" }],
      activation: { "mcpServers/probe": true },
    };
    await expect(resolveSolverResources("opencode", request, root, { mcp: "disabled" })).rejects.toThrow(/conflict/);
  }));

test("direct Pi resource directories enforce MCP policy after activation", () =>
  fixture(async root => {
    await mkdir(join(root, "mcp"));
    await writeFile(join(root, "mcp", "probe.json"), JSON.stringify({
      name: "probe", transport: "sse", url: "http://localhost:8123/events",
    }));
    const policy = { mcp: "disabled" as const };
    await expect(resolveSolverResources("pi", { path: root }, root, policy)).rejects.toThrow(/conflict/);
    const selected = await resolveSolverResources("pi", {
      path: root, activation: { "mcpServers/probe": false },
    }, root, policy);
    expect(await readdir(selected.path!)).toEqual(["skills"]);
  }));

test("SimpleAgent keeps independent settings across last-Skill deactivation and reload", () =>
  fixture(async root => {
    const solver = { name: "simpleagent", config: { resources: { settings: { defaultTools: ["read"] },
      skills: ["skills/one"], activation: { "skills/one": false } } } };
    const method = harnessConfiguration.resolveReferences!;
    const resolve = () => method({ evaluation: { solver } } as unknown as Parameters<typeof method>[0],
      { path: join(root, "input.yaml"), env: {}, expand: (s: string) => s });
    await resolve();
    await resolve();
    const { parseSimpleAgentConfig } = await import("../../src/domains/harness/solvers/simpleagent.js");
    expect(parseSimpleAgentConfig(solver.config).resources).toEqual({ settings: { defaultTools: ["read"] } });
  }));

test("SimpleAgent materializes the effective inline settings before activation and preserves the input", () =>
  fixture(async root => {
    await writeFile(join(root, "settings.json"), "{}");
    const settings = { defaultTools: ["read"] };
    const result = await resolveSolverResources("simpleagent", {
      path: root, settings, activation: { "skills/one": false, "skills/two": false },
    }, root);
    expect(await readdir(result.path!)).toEqual(["settings.json"]);
    expect(await readFile(join(result.path!, "settings.json"), "utf8")).toBe(JSON.stringify(settings, null, 2) + "\n");
    expect(await readFile(join(root, "settings.json"), "utf8")).toBe("{}");
    const restored = await resolveSolverResources("simpleagent", { path: result.inventoryPath }, root);
    expect(restored.path).toBe(result.path);
  }));
