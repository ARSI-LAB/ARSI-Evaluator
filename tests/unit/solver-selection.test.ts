import { test, expect } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  solverCapabilities,
  solverNames,
  resolveSolverResources,
  normalizeCapabilities,
  readSkillSnapshot,
} from "../../src/index.js";
import { mergeServers, parseServers } from "../../src/domains/harness/solvers/capabilities.js";
import { parseCodexConfig } from "../../src/domains/harness/solvers/codex.js";
import { parseClaudeCodeConfig } from "../../src/domains/harness/solvers/claudecode.js";
import { harnessConfiguration } from "../../src/domains/harness/configuration.js";
import { boundSkills, withSkillSnapshot } from "../../src/domains/harness/solvers/resources.js";
const server = { name: "tools", transport: "http" as const, url: "https://example.com/mcp" };
const skill = "---\nname: math\ndescription: Check math\n---\nCheck every answer.\n";
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "selection-"));
  try {
    await mkdir(join(root, "lib/math/references"), { recursive: true });
    await writeFile(join(root, "lib/math/SKILL.md"), skill);
    await writeFile(join(root, "lib/math/references/rule.txt"), "use multiplication");
    await writeFile(join(root, "config.toml"), 'model_verbosity = "low"\n');
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the static contract exposes runtime restrictions without promising execution", () => {
  expect(solverCapabilities("minimaxcode")).toMatchObject({
    scope: "declaration", patchRequired: ["mcp", "maxTurns"], patchVersion: expect.any(String),
  });
  expect(solverCapabilities("dsh").policyRuntime).toMatchObject({ when: "explicit-policy", version: expect.any(String) });
  expect(solverCapabilities("hermes").policyRuntime).toMatchObject({ environment: "docker", network: "model-api" });
  expect(solverCapabilities("custom").requires).toMatch(/executable/);
});

test.each(solverNames)("explicit resource and policy contract for %s", (name) => {
  const descriptor = solverCapabilities(name);
  const noTools = ["custom", "dify", "choice-logprobs"].includes(name);
  expect(descriptor.controls.includes("tools")).toBe(!noTools && name !== "hermes");
  expect(descriptor.resources.includes("skills")).toBe(
    !["choice-logprobs", "dify"].includes(name),
  );
  expect(descriptor.resources.includes("plugins")).toBe(!["deepagents", "choice-logprobs"].includes(name));
  expect(descriptor.mcpTransports.length > 0).toBe(!["choice-logprobs", "dify"].includes(name));
  const config = { capabilities: { webSearch: "disabled", webFetch: "disabled" } };
  if (noTools) expect(() => normalizeCapabilities(name, config)).toThrow();
  else {
    normalizeCapabilities(name, config);
    expect(config).toEqual({ webSearch: "disabled", webFetch: "disabled" });
  }
  expect(() => normalizeCapabilities(name, { capabilities: { unknown: "disabled" } })).toThrow();
});

test("conflicts and unsupported access fail before launch", () => {
  const config = { capabilities: { tools: { allow: ["Read"], deny: ["Bash"] } } };
  normalizeCapabilities("claudecode", config);
  expect(parseCodexConfig({ shellTool: "enabled" })).toEqual({ shellTool: "enabled" });
  expect(() => parseCodexConfig({ shellTool: "enabled", tools: "none" })).toThrow();
  expect(parseClaudeCodeConfig(config).toolRules?.allow).toEqual(["Read"]);
  expect(() => parseClaudeCodeConfig({ toolRules: { allow: ["Read"], deny: ["Read"] } })).toThrow();
  expect(() => normalizeCapabilities("codex", { capabilities: { tools: { allow: ["Read"] } } })).toThrow();
  expect(() =>
    normalizeCapabilities("codex", { shellTool: "disabled", capabilities: { shell: "default" } }),
  ).toThrow();
  expect(() => normalizeCapabilities("hermes", { capabilities: { webSearch: "disabled" } })).toThrow();
  expect(() => mergeServers([server], [server])).toThrow();
  expect(() => parseServers([{ ...server, url: "https://user:pass@example.com/mcp" }])).toThrow();
  expect(() => parseServers([{ ...server, transport: "sse" }], "codex")).toThrow();
});

test("the loader forwards declared MCP servers through the prepared solver's public task", async () => {
  const input = {
    evaluation: { solver: { name: "pi", config: { resources: { mcpServers: [server] } } } },
  } as unknown as Parameters<NonNullable<typeof harnessConfiguration.normalize>>[0];
  await harnessConfiguration.resolveReferences!(input, { path: "example.yaml", env: {}, expand: (x) => x });
  const normalized = harnessConfiguration.normalize!(input);
  expect(normalized.protocolOptions?.agentMcpServers).toEqual([server]);
  expect(() => harnessConfiguration.validateOptions!(normalized.protocolOptions!)).not.toThrow();
  expect(() => harnessConfiguration.validateOptions!({ agentMcpServers: [{ ...server, url: "file:///tmp" }] })).toThrow();
  expect(() => harnessConfiguration.validateOptions!({ solveTimeoutSeconds: 0.5 })).toThrow();
  expect(() => harnessConfiguration.normalize!({
    ...input, evaluation: { ...input.evaluation, agentMcpServers: [server] },
  })).toThrow(/solver.config.resources/);
  expect(normalized.components?.solver).toEqual({ name: "pi", config: {} });
});

test("resource lists freeze full directories and validated native files outside the runtime", () =>
  fixture(async (root) => {
    const selected = await resolveSolverResources(
      "codex",
      { skills: ["lib"], nativeConfig: "config.toml", mcpServers: [server] },
      root,
    );
    const snapshot = await readSkillSnapshot(selected.path!);
    expect(snapshot.servers).toEqual([server]);
    expect(snapshot.native).toEqual({ model_verbosity: "low" });
    expect(snapshot.skills[0]?.files?.[0]?.path).toBe("references/rule.txt");
    const payload = await withSkillSnapshot(undefined, selected.path!, root, new AbortController().signal);
    try {
      expect(payload?.files.map((f) => f.target).sort()).toEqual([
        "runtime/resources/mcp/tools.json",
        "runtime/resources/native/config.toml",
        "runtime/resources/skills/math/SKILL.md",
        "runtime/resources/skills/math/references/rule.txt",
      ]);
      await writeFile(join(root, "lib/math/SKILL.md"), skill + "changed");
      expect(await boundSkills(undefined, selected.path!, root)).toEqual(snapshot);
    } finally {
      await payload?.dispose?.();
    }
  }));

test("resource selections reject collisions, untrusted paths and routing overrides", () =>
  fixture(async (root) => {
    await expect(resolveSolverResources("codex", { skills: ["lib", "lib/math"] }, root)).rejects.toThrow(
      /Duplicate/,
    );
    await expect(resolveSolverResources("codex", { plugins: ["lib"] }, root)).rejects.toThrow();
    await expect(
      resolveSolverResources("codex", { skills: ["lib"] }, root, { skills: "disabled" }),
    ).rejects.toThrow();
    await expect(
      resolveSolverResources(
        "codex",
        { skills: [{ git: "file:///tmp/run", ref: "main", path: "math" }] },
        root,
      ),
    ).rejects.toThrow();
    await expect(
      resolveSolverResources("pi", { mcpServers: [server] }, root, { mcp: "disabled" }),
    ).rejects.toThrow();
    await writeFile(join(root, "config.toml"), 'model_provider = "invalid"');
    await expect(resolveSolverResources("codex", { nativeConfig: "config.toml" }, root)).rejects.toThrow();
    if (process.platform !== "win32") {
      await symlink(join(root, "config.toml"), join(root, "lib/math/assets"));
      await expect(resolveSolverResources("codex", { skills: ["lib"] }, root)).rejects.toThrow();
    }
  }));

test("DSH and Hermes select plugin directories, Pi composes skills and extensions", () =>
  fixture(async (root) => {
    await mkdir(join(root, "addition"));
    await writeFile(join(root, "addition/package.json"), '{"name":"addition"}');
    await writeFile(join(root, "addition/plugin.yaml"), "name: addition");
    for (const solver of ["dsh", "hermes"]) {
      const standalone = await resolveSolverResources(solver, { skills: ["lib"] }, root);
      expect(await readFile(join(standalone.path!, "skills/math/SKILL.md"), "utf8")).toBe(skill);
      const result = await resolveSolverResources(solver, { plugins: ["addition"], skills: ["lib"] }, root);
      expect(await readFile(join(result.path!, "skills/math/SKILL.md"), "utf8")).toBe(skill);
      expect(await readFile(join(result.path!, "plugins/addition/plugin.yaml"), "utf8")).toContain(
        "addition",
      );
    }
    await expect(resolveSolverResources("pi", { extensions: ["addition"] }, root)).rejects.toThrow(/Missing pi.extensions/);
    await writeFile(join(root, "addition/package.json"), JSON.stringify({ name: "addition", pi: { extensions: ["./index.js"] } }));
    await writeFile(join(root, "addition/index.js"), "export default function init() {}");
    const pi = await resolveSolverResources("pi", { skills: ["lib"], extensions: ["addition"] }, root);
    expect(await readFile(join(pi.path!, "extensions/addition/index.js"), "utf8")).toContain("init");
    expect(await readFile(join(pi.path!, "skills/math/SKILL.md"), "utf8")).toBe(skill);
  }));
