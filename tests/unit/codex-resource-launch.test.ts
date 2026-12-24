import { test, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { codexRuntimeInstallation } from "../../src/runtimes/codex/runtime.js";
import { readSkillSnapshot, validateSnapshot } from "../../src/domains/harness/solvers/resources.js";
const role = 'name = "reviewer"\ndescription = "reviews"\ndeveloper_instructions = "review carefully"\n';
async function file(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}
test("the CLI launcher filters disabled plugin files, stages the selected role and flattens allowed settings", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "codex-load-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const resources = join(root, "resources");
  const ui = "interface:\n  display_name: Daily\n";
  await file(join(resources, "skills/daily/SKILL.md"), "---\nname: daily\ndescription: Plan\nmetadata:\n  short-description: Daily\n---\nPlan tasks");
  await file(join(resources, "skills/daily/agents/openai.yaml"), ui);
  await file(join(resources, "plugins/sample/plugin.json"), '{"name":"sample"}');
  await file(join(resources, "subagents/reviewer/agent.toml"), role);
  await file(
    join(resources, "mcp/calc.json"),
    '{"name":"calc","transport":"http","url":"http://localhost:1234/mcp"}',
  );
  await file(
    join(resources, "native/config.toml"),
    '[agents]\nmax_threads = 4\n[plugins."sample@local"]\nenabled = false\n[mcp_servers.calc]\nenabled_tools=["sum"]\n',
  );
  const snapshot = await readSkillSnapshot(resources);
  validateSnapshot(snapshot, "codex");
  expect(() => validateSnapshot(snapshot, "codex", { subagent: "disabled" })).toThrow(/delegation/u);
  const runtime = await codexRuntimeInstallation(new AbortController().signal);
  for (const { source, target } of runtime.launcherFiles ?? [])
    await file(join(root, target), await readFile(source, "utf8"));
  const entry = join(root, "probe.mjs");
  const attempt = join(root, "attempt");
  await file(
    entry,
    [
      'import { readFileSync, existsSync } from "node:fs";',
      "const home = process.env.CODEX_HOME;",
      'if (process.argv[2] !== "exec") throw Error("disabled plugin installer ran");',
      'console.log(JSON.stringify({args:process.argv.slice(3),plugins:existsSync(home+"/solver-plugins"),',
      'ui:readFileSync(home+"/skills/daily/agents/openai.yaml","utf8"),',
      'role:readFileSync(home+"/agents/reviewer.toml","utf8")}));',
    ].join("\n"),
  );
  const run = promisify(execFile)(process.execPath, [join(root, "launch.mjs"), attempt, entry, "exec", "-"], {
    cwd: root,
    timeout: 12000,
  });
  run.child.stdin!.end(
    JSON.stringify({
      toolPolicy: { webSearch: "disabled" },
      fetchNetwork: "none",
      nativeConfig: snapshot.native,
      solverSkills: snapshot.skills,
      pluginFiles: snapshot.extra?.filter((f) => f.path.startsWith("plugins/")),
      agentFiles: snapshot.extra?.filter((f) => f.path.startsWith("subagents/")),
      mcpServers: snapshot.servers,
      prompt: "Read resources",
      apiKey: "fixture",
    }),
  );
  const { stdout } = await run;
  const [config, accounting] = stdout.trimEnd().split("\n");
  const actual = JSON.parse(config ?? "");
  expect(JSON.parse(accounting ?? "")).toEqual({ type: "evaluator.model_usage", requests: 0, reported: 0, usage: {} });
  expect(actual).toMatchObject({ plugins: false, role, ui });
  expect(actual.args).toContain("agents.max_threads=4");
  expect(actual.args).toContain('mcp_servers.calc.enabled_tools=["sum"]');
  expect(actual.args).toContain('mcp_servers.calc.url="http://localhost:1234/mcp"');
  expect(actual.args).not.toContain('plugins={"sample@local":{"enabled":false}}');
}, 20000);

test.for(["external", "ignored", "task", "unknown"])("local Codex checks the effective exclusions before exec (%s)", { timeout: 20000 }, async (scenario, {
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "codex-discovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, "task");
  const personal = join(root, "personal", "SKILL.md");
  const repo = join(cwd, ".agents/skills/project/SKILL.md");
  const external = join(root, ".agents/skills/unrelated/SKILL.md");
  await file(external, "broken");
  const errors = [{ path: scenario === "task" ? repo : scenario === "unknown" ? undefined : external }];
  await file(personal, "private");
  await file(repo, "project");
  const runtime = await codexRuntimeInstallation(new AbortController().signal);
  for (const { source, target } of runtime.launcherFiles ?? [])
    await file(join(root, target), await readFile(source, "utf8"));
  const entry = join(root, "cli.mjs");
  await file(entry, `
    import { createInterface } from "node:readline";
    import { existsSync, readFileSync } from "node:fs";
    const config = process.env.CODEX_HOME + "/config.toml";
    if (process.argv[2] === "exec") console.log("executed");
    else if (process.argv[2] === "app-server") {
      const excluded = existsSync(config) && readFileSync(config, "utf8").includes(JSON.stringify(${JSON.stringify(personal)}));
      for await (const line of createInterface({input: process.stdin})) {
        const {id,method} = JSON.parse(line);
        const skills = [
          {scope:"repo", path:${JSON.stringify(repo)}, enabled:true},
          {scope:"user", path:${JSON.stringify(personal)}, enabled:${scenario === "ignored"} || !excluded},
        ];
        const result = method === "initialize" ? {} : { data: [{cwd:process.cwd(), skills, errors:${JSON.stringify(errors)}}] };
        console.log(JSON.stringify({id, result}));
      }
    }
  `);
  const run = promisify(execFile)(process.execPath, [join(root, "launch.mjs"), join(root, "home"), entry, "exec", "-"], {
    cwd, timeout: 12000,
  });
  run.child.stdin!.end(JSON.stringify({ isolateSkills: true, toolPolicy: { mcp: "disabled" },
    apiKey: "fixture", prompt: "hello", outputDir: root }));
  if (scenario === "task" || scenario === "unknown") {
    await expect(run).rejects.toMatchObject({ stdout: "", stderr: expect.stringMatching(/Invalid selected|Unattributed/u) });
  } else if (scenario === "ignored") {
    await expect(run).rejects.toMatchObject({ stdout: "", stderr: expect.stringContaining("did not apply skill isolation") });
  } else {
    const [status, accounting] = (await run).stdout.trimEnd().split("\n");
    expect(status).toBe("executed");
    expect(JSON.parse(accounting ?? "")).toMatchObject({ type: "evaluator.model_usage", requests: 0 });
    const result = await readFile(join(root, "solver-skills.json"), "utf8");
    expect(JSON.parse(result)).toMatchObject({ excluded: 1, workspace: 1, invalidExternal: 1 });
    expect(result).not.toMatch(/personal|unrelated/u);
  }
  expect(await readFile(personal, "utf8")).toBe("private");
});
