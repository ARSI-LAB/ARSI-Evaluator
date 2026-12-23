import { expect, test, vi } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessConfiguration } from "../../src/domains/harness/configuration.js";
import { resourceLocation } from "../../src/domains/harness/solvers/resource-format.js";
import { resolveSolverResources } from "../../src/domains/harness/solvers/resolve-resources.js";
import { readSkillSnapshot } from "../../src/domains/harness/solvers/resources.js";

test.each(["pi", "simpleagent"])("%s inventories native Markdown roots, ignores and lock files before publication", async name => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tree-"));
  const root = join(dir, "root");
  const pkg = join(root, "extensions/review");
  const tools = join(pkg, "tools");
  try {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    await mkdir(tools, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ pi: { skills: ["./tools"] } }));
    const skill = "---\nname: direct\ndescription: Review\n---\nReview changes";
    await writeFile(join(tools, "direct.md"), skill);
    const lock = join(root, "dependencies.lock");
    await writeFile(lock, '{"python":{"packages":1}}');
    await expect(resolveSolverResources(name, { path: root, activation: { "plugins/review": false } }, dir))
      .rejects.toThrow(/python.packages/);
    await expect(readdir(join(dir, ".cache/arsi-evaluator/resources"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(lock, '\uFEFF{"python":{"packages":[]}}');
    const scan = async (resources: Record<string, unknown>) => {
      const files: string[] = [];
      await resolveSolverResources(name, resources, dir, {}, undefined, undefined,
        async (_dir, _signal, discovered) => { files.push(...discovered ?? []); });
      return files;
    };
    const direct = "extensions/review/tools/direct.md";
    for (const input of [{ path: root }, { plugins: [pkg] }]) expect(await scan(input)).toEqual([direct]);
    await mkdir(join(tools, "audit/docs"), { recursive: true });
    await writeFile(join(tools, "audit/SKILL.md"), skill);
    await writeFile(join(tools, "audit/docs/SKILL.md"), "reference only");
    await writeFile(join(tools, "notes.md"), "ignored");
    await writeFile(join(tools, ".ignore"), "notes.md\n");
    for (const enabled of [true, false])
      expect(await scan({ plugins: [pkg], activation: { "plugins/review": enabled } }))
        .toEqual(["extensions/review/tools/audit/SKILL.md", direct]);
    await writeFile(join(tools, "oauth.dpapi"), "synthetic");
    await expect(scan({ plugins: [pkg] })).rejects.toThrow(/private state/);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

test("external Solver owns resources, runtime, capabilities and transport options", async () => {
  const solver = { name: "local-cpu", config: {
    resources: { cpu: 2 }, capabilities: { workers: true },
    runtime: { repository: "business-name" }, agentMcpServers: { native: true },
  } };
  const original = structuredClone(solver);
  const method = harnessConfiguration.resolveReferences!;
  const input = { evaluation: { solver } } as unknown as Parameters<typeof method>[0];
  expect(await method(input, { path: "input.yaml", env: {}, expand: s => s })).toEqual({});
  expect(harnessConfiguration.normalize!(input)).toEqual({ components: { solver: original } });
  expect(solver).toEqual(original);
});

test("public resource locations use Solver-specific folders and aliases", () => {
  expect(resourceLocation("pi", "instructions/AGENTS.md")).toMatchObject({ path: "AGENTS.md", directory: false });
  expect(resourceLocation("opencode", "instructions/AGENTS.md").path).toBe("instructions/AGENTS.md");
  expect(resourceLocation("pi", "plugins/a")).toEqual({ path: "extensions/a", id: "extensions/a", directory: true });
  expect(resourceLocation("qwencode", "mcpServers/a").path).toBe("mcp/a.json");
});

test("directory snapshots and lists reject the same private attachments before staging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "private-attachments-"));
  const skill = join(dir, "skills/review");
  try {
    await mkdir(join(skill, "assets"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: audit\n---\nReview");
    for (const name of ["id_ecdsa", "id_dsa.backup", "_netrc", "client.key"]) {
      const path = join(skill, "assets", name);
      await writeFile(path, "synthetic");
      await expect(readSkillSnapshot(dir)).rejects.toThrow(/private/);
      await expect(resolveSolverResources("custom", { path: dir }, dir)).rejects.toThrow(/private/);
      await expect(resolveSolverResources("custom", { skills: [skill] }, dir)).rejects.toThrow(/private/);
      await rm(path);
    }
    await writeFile(join(dir, "credentials.json"), "{}");
    await expect(resolveSolverResources("custom", { nativeConfig: "credentials.json" }, dir)).rejects.toThrow(/private/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["pi", "simpleagent"])("%s admits ordinary YAML roots and lists through the same credential checks", async name => {
  const dir = await mkdtemp(join(tmpdir(), "login-files-"));
  const skill = join(dir, "skills/review");
  try {
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill,"SKILL.md"),"review");
    const method = harnessConfiguration.resolveReferences!;
    const resolve = (resources: unknown) => method({evaluation:{solver:{name,config:{resources}}}} as unknown as Parameters<typeof method>[0],
      { path: join(dir,"eval.yaml"),env:{},expand:s=>s });
    for (const file of ["id_ecdsa", ".credentials.json", "auth.json", "kimi-code.json", "credentials.json", "credential-secret", "api-key.txt"]) {
      await writeFile(join(skill,file),"mock");
      for(const input of [{path:"."},{skills:[skill]},{path:dir,activation:{"skills/review":false}}])
        await expect(resolve(input)).rejects.toThrow(/private|Unexpected Harness resource|Invalid resource path/);
      await rm(join(skill,file));
    }
    expect(await resolve({path:"."})).toEqual({});
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test.each(["pi","simpleagent"])("%s resolves declared plugin Skills and checks combined MCP names before publication", async name=>{
  const dir=await mkdtemp(join(tmpdir(),"declared-skills-"));
  vi.stubEnv("HOME",dir);
  vi.stubEnv("USERPROFILE",dir);
  try {
    const pkg=join(dir,"review");
    await mkdir(join(pkg,"tools/audit"),{recursive:true});
    await mkdir(join(dir,"root/mcp"),{recursive:true});
    const server={name:"docs",transport:"http",url:"https://example.org/mcp"};
    await writeFile(join(dir,"root/mcp/docs.json"),JSON.stringify(server));
    for (const activation of [undefined,{"mcpServers/docs":true},{"mcpServers/docs":false}]) {
      await expect(resolveSolverResources(name,{path:"root",mcpServers:[server],activation},dir)).rejects.toThrow(/Duplicate MCP/);
    }
    await writeFile(join(pkg,"index.js"),"export default () => {}");
    const manifest=async (mixed:boolean)=>writeFile(join(pkg,"package.json"),
      JSON.stringify({pi:{skills:["./tools/audit"],...(mixed&&{extensions:["./index.js"]})}}));
    for(const mixed of [false,true]){
      await manifest(mixed);
      for(const enabled of [true,false]) {
        await expect(resolveSolverResources(name,{plugins:[pkg],activation:{"plugins/review":enabled}},dir))
          .rejects.toThrow(/Missing Pi skill/);
      }
    }
    await expect(readdir(join(dir,".cache/arsi-evaluator/resources"))).rejects.toMatchObject({code:"ENOENT"});
    await writeFile(join(pkg,"tools/audit/SKILL.md"),"fixture");
    await writeFile(join(dir,"settings.json"),"\uFEFF{}");
    const paths:string[]=[];
    await resolveSolverResources(name,{plugins:[pkg],nativeConfig:"settings.json",activation:{"plugins/review":false}},dir,{},undefined,undefined,
      async (_dir,_signal,files)=>{paths.push(...files??[]);});
    expect(paths).toEqual(["extensions/review/tools/audit/SKILL.md"]);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir,{recursive:true,force:true});
  }
});

test.each(["pi", "simpleagent"])("%s checks MCP and plugin entries before publishing either tree", async name => {
  const dir = await mkdtemp(join(tmpdir(), "pi-input-"));
  try {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    const cache = join(dir, ".cache/arsi-evaluator/resources");
    const root = join(dir, "root");
    const plugin = join(dir, "review");
    await mkdir(join(root, "mcp"), { recursive: true });
    await mkdir(plugin);
    await writeFile(join(root, "AGENTS.md"), "Review");
    await writeFile(join(plugin, "package.json"), JSON.stringify({ pi: { extensions: ["./review.js"] } }));
    const server = (url: string) => writeFile(join(root, "mcp/docs.json"), JSON.stringify({ name: "docs", transport: "http", url }));
    await server("https://service.invalid/mcp?token=fixture");
    await expect(resolveSolverResources(name, { path: root }, dir)).rejects.toThrow(/Invalid Pi MCP resource/);
    for (const enabled of [true, false]) {
      await expect(resolveSolverResources(name, { path: root, activation: { "mcpServers/docs": enabled } }, dir))
        .rejects.toThrow(/Invalid Pi MCP resource/);
      await expect(resolveSolverResources(name, { plugins: [plugin], instructions: ["root/AGENTS.md"],
        activation: { "plugins/review": enabled } }, dir)).rejects.toThrow(/Missing Pi extension file/);
      await expect(readdir(cache)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await server("https://service.invalid/mcp");
    const valid = await resolveSolverResources(name, { path: root, activation: { "mcpServers/docs": false } }, dir);
    expect(await readdir(valid.path!)).toEqual(["AGENTS.md"]);
    expect(await readdir(join(valid.inventoryPath!, "mcp"))).toEqual(["docs.json"]);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an invalid active or inactive inventory cannot publish files in the SDK cache", async () => {
  const dir = await mkdtemp(join(tmpdir(), "private-inventory-"));
  try {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    const root = join(dir, "input");
    const skill = join(root, "skills/review");
    const cache = join(dir, ".cache/arsi-evaluator/resources");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: test\n---\nReview");
    for (const active of [true, false]) {
      const activation = { "skills/review": active };
      for (const file of ["credentials.yaml", "unexpected.txt"]) {
        await writeFile(join(root, file), "fixture");
        await expect(resolveSolverResources("qwencode", { path: root, activation }, dir)).rejects.toThrow();
        await rm(join(root, file));
      }
      await writeFile(join(skill, "client.key"), "fixture");
      await expect(resolveSolverResources("qwencode", { skills: [skill], activation }, dir)).rejects.toThrow(/private/);
      await rm(join(skill, "client.key"));
      await expect(resolveSolverResources("qwencode", { skills: [skill], activation }, dir, {}, undefined, undefined,
        async path => {
          expect(await readdir(join(path, "skills"))).toEqual(["review"]);
          throw Error("caller policy");
        })).rejects.toThrow("caller policy");
      await expect(readdir(cache)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
