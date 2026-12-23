import { expect, test } from "vitest";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveSolverResources, solverCapabilities } from "../../src/index.js";
import {
  boundSkills,
  validateSnapshot,
  withSkillSnapshot,
} from "../../src/domains/harness/solvers/resources.js";
import { workflowPlugins, checkWorkspacePlugins } from "../../src/runtimes/dify/plugin-dependencies.js";
import {
  stagePlugins,
  stageHomeFiles,
  localMarketplace,
  pluginCommand,
} from "../../src/runtimes/shared/assets/task-resources.mjs";

async function fixture(
  run: (root: string, put: (path: string, text: string) => Promise<void>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "native-extensions-"));
  try {
    await run(root, async (path, text) => {
      const file = join(root, path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, text);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each([
  "codex",
  "claudecode",
  "codebuddy",
  "trae",
  "zcode",
  "kimicode",
  "qwencode",
  "minimaxcode",
  "opencode",
])("%s captures native packages outside the engine and reloads the frozen bytes", async (name) =>
  fixture(async (root, put) => {
    const manifest = solverCapabilities(name).manifests[0]!;
    await put("probe/" + manifest, JSON.stringify({ name: "probe", version: "1.0.0" }));
    const path = "probe/skills/review/SKILL.md";
    await put(path, "Check the answer");
    const request = { plugins: ["probe"] };
    const selected = await resolveSolverResources(name, request, root);
    const signal = AbortSignal.timeout(10000);
    const archive = await withSkillSnapshot(undefined, selected.path, root, signal);
    try {
      expect(archive?.files.some((f) => f.target === "runtime/resources/plugins/" + path)).toBe(true);
      await put(path, "Changed the rule");
      const next = await resolveSolverResources(name, request, root);
      expect(next.path).not.toBe(selected.path);
      const snapshot = validateSnapshot(await boundSkills(undefined, selected.path, root, signal), name);
      expect(() => validateSnapshot(snapshot, name, { skills: "disabled" })).toThrow(/conflict/);
      const plugins = await stagePlugins(snapshot?.extra, root);
      expect(await readFile(join(plugins[0]!.dir, "skills/review/SKILL.md"), "utf8")).toBe(
        "Check the answer",
      );
      if (name === "codex") {
        const market = await localMarketplace(plugins, root, true);
        const body = JSON.parse(await readFile(join(market, ".agents/plugins/marketplace.json"), "utf8"));
        expect(body.plugins[0].source.path).toBe("./probe");
      }
    } finally {
      await archive?.dispose?.();
    }
  }),
);

test("plugin paths and embedded controls cannot bypass the resource policy", async () =>
  fixture(async (root, put) => {
    await put("probe/.codex-plugin/plugin.json", '{"name":"other"}');
    const resolve = () => resolveSolverResources("codex", { plugins: ["probe"] }, root, { mcp: "disabled" });
    await expect(resolve()).rejects.toThrow(/match/);
    await put("probe/.codex-plugin/plugin.json", '{"name":"probe","skills":"../outside"}');
    await expect(resolve()).rejects.toThrow(/plugin-local/);
    await put("probe/.codex-plugin/plugin.json", '{"name":"probe"}');
    await put("probe/.mcp.json", "{}");
    await expect(resolve()).rejects.toThrow(/MCP/);
    await expect(stagePlugins([{ path: "plugins/ok/../bad", data: "" }], root)).rejects.toThrow();
  }));

test("installation uses a private home, literal arguments and no inherited credentials", async () =>
  fixture(async (root, put) => {
    await put(
      "installer.cjs",
      "require('node:fs').writeFileSync('observed', JSON.stringify([process.argv[2], process.env.HOME, process.env.TEST_PLUGIN_TOKEN]))",
    );
    const key = "TEST_PLUGIN_TOKEN";
    const previous = process.env[key];
    try {
      process.env[key] = "test";
      await pluginCommand(root, process.execPath, [join(root, "installer.cjs")])("plugin name & argument");
      expect(JSON.parse(await readFile(join(root, "observed"), "utf8"))).toEqual([
        "plugin name & argument",
        root,
        null,
      ]);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }));

test("Dify checks an exact workflow dependency, reads the workspace without changing it and rejects a version mismatch", async () =>
  fixture(async (root, put) => {
    const identifier = "acme/demo:1.0.0@" + "a".repeat(64);
    await put(
      "workflow.yaml",
      JSON.stringify({
        dependencies: [{ type: "marketplace", value: { marketplace_plugin_unique_identifier: identifier } }],
      }),
    );
    await put("plugins/demo/dependency.json", JSON.stringify({ identifier }));
    const required = await workflowPlugins(root);
    const client = (version: string) => ({
      call: async (method: string, path: string) => {
        expect(method).toBe("GET");
        expect(path).toContain("/plugin/list?");
        return {
          status: 200,
          text: "",
          body: { plugins: [{ plugin_unique_identifier: version }], total: 1 },
        };
      },
    });
    await checkWorkspacePlugins(client(identifier), required);
    await expect(checkWorkspacePlugins(client("different"), required)).rejects.toThrow(/missing/);
    await put("workflow.yaml", "dependencies: []");
    await expect(workflowPlugins(root)).rejects.toThrow(/match/);
  }));

test("resource aliases resolve to the native tree and preserve package types", async () =>
  fixture(async (root, put) => {
    await put("probe/manifest.json", JSON.stringify({ id: "probe", package_type: "plugin" }));
    const selected = await resolveSolverResources("jiuwenswarm", { plugins: ["probe"] }, root);
    expect(await readFile(join(selected.path!, "packages/probe/manifest.json"), "utf8")).toContain("plugin");
    await expect(resolveSolverResources("jiuwenswarm", { agentGroups: ["probe"] }, root)).rejects.toThrow(
      /agent_group/,
    );
    await put("probe/package.json", JSON.stringify({ name: "probe", pi: { extensions: ["index.js"] } }));
    await put("probe/index.js", "export default function() {}");
    for (const name of ["pi", "simpleagent"]) {
      const result = await resolveSolverResources(name, { packages: ["probe"] }, root);
      expect(await readFile(join(result.path!, "extensions/probe/index.js"), "utf8")).toContain("export");
      await expect(
        resolveSolverResources(name, { plugins: ["probe"], extensions: ["probe"] }, root),
      ).rejects.toThrow(/Duplicate/);
    }
  }));

test.each(["claudecode", "codebuddy", "kimicode", "minimaxcode", "opencode", "qwencode", "trae", "zcode"])(
  "%s accepts explicit native instructions and a named child in an isolated attempt",
  async (name) =>
    fixture(async (root, put) => {
      const instruction = solverCapabilities(name).instructions[0]!;
      const toml = name === "trae";
      const nested = name === "minimaxcode";
      const suffix = toml ? "toml" : "md";
      const agent = toml
        ? 'name = "reviewer"\ndescription = "Review"\ndeveloper_instructions = "Check."\n'
        : "---\nname: reviewer\ndescription: Review\n---\nCheck.\n";
      await put(instruction, "Native policy");
      await put("reviewer/agent." + suffix, agent);
      const resources = { instructions: [instruction], subagents: ["reviewer"] };
      const selected = await resolveSolverResources(name, resources, root);
      const snapshot = await boundSkills(undefined, selected.path, root, AbortSignal.timeout(10000));
      expect(() => validateSnapshot(snapshot, name, { subagent: "disabled" })).toThrow();
      await expect(resolveSolverResources(name, { instructions: ["other.md"] }, root)).rejects.toThrow();
      await expect(
        resolveSolverResources(name, { instructions: [instruction, instruction] }, root),
      ).rejects.toThrow(/Duplicate/);
      const attempt = join(root, "attempt");
      await stageHomeFiles(snapshot?.extra, attempt, nested ? "nested" : suffix);
      expect(await readFile(join(attempt, instruction), "utf8")).toBe("Native policy");
      expect(
        await readFile(join(attempt, "agents/reviewer" + (nested ? "/agent.md" : "." + suffix)), "utf8"),
      ).toBe(agent);
      await expect(stageHomeFiles(snapshot?.extra, attempt, nested ? "nested" : suffix)).rejects.toThrow(
        /EEXIST/,
      );
      if (!toml) {
        for (const body of [
          "name: other",
          "name: reviewer\nhooks: {}",
          "name: reviewer\npermissionMode: default",
        ]) {
          await put("reviewer/agent.md", "---\n" + body + "\n---\nCheck.");
          await expect(resolveSolverResources(name, resources, root)).rejects.toThrow(/mismatch|control/);
        }
      }
    }),
);

test.each(["pi", "jiuwenswarm", "deepagents"] as const)(
  "%s defaults are materialized independently of package-manager hard links",
  async (name) => {
    const { preparedDefaults } = await import("../../src/domains/harness/solvers/resolve-resources.js");
    const { collectFiles } = await import("../../src/domains/harness/solvers/resource-files.js");
    const root = await preparedDefaults(name);
    expect((await collectFiles(root)).map((item) => item.path)).toEqual(
      {
        pi: ["settings.json"],
        jiuwenswarm: ["config/config.yaml"],
        deepagents: ["agent.py", "langgraph.json", "pyproject.toml"],
      }[name],
    );
    await fixture(async (dir, put) => {
      await put("input", "linked resource");
      await link(join(dir, "input"), join(dir, "alias"));
      await expect(collectFiles(dir)).rejects.toThrow(/regular resource files/);
    });
  },
);
