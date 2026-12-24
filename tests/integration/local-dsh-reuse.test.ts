import { executionAccess } from "../../src/core/validation/environment-access.js";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { DshSolver } from "../../src/domains/harness/solvers/dsh.js";
import { LocalEnvironment } from "../../src/plugins/environments/local/environment.js";

// The SDK boundary is controlled; environment, runtime resolution, subprocesses,
// candidate installation and local runtime invocation are real.
const fixture = vi.hoisted(() => ({ runner: "", version: "0.1.6-alpha.2" }));
vi.mock("../../src/runtimes/dsh/assets/resources.mjs", () => ({
  inspect: async (root: string) => ({ digest: root, harness: { name: "dsh", versionRange: fixture.version } }),
}));
vi.mock("../../src/runtimes/shared/runtime-files.js", () => ({
  stagingFiles: async () => [{ source: fixture.runner, target: "dsh/assets/install.mjs" }],
  stagingProbe: () => ({ executable: "node", args: ["--eval", "process.exit(0)"] }),
  hashRuntimeSource: async (hash: { update(value: string): void }) => { hash.update("fixture-assets"); },
}));
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "local-dsh-reuse-"))); roots.push(root);
  const bin = join(root, "bin.js");
  await writeFile(join(root, "package.json"), '{"name":"test-runtime","type":"module"}');
  await writeFile(bin, `import fs from 'node:fs';import path from 'node:path';if(process.argv.includes('--version')) console.log('0.1.6-alpha.2');else if(process.argv.includes('--dump-config'))process.stdout.write(fs.readFileSync(path.join(process.env.DSH_HOME,'settings.yaml'),'utf8'));else if(process.argv.includes('--help'))console.log('fixture help');else throw Error('Unexpected model call');`);
  fixture.runner = join(root, "runner.mjs");
  await writeFile(fixture.runner, `import fs from 'node:fs/promises';
import path from 'node:path';
const [root, home, digest] = process.argv.slice(2);
await fs.mkdir(home, {recursive:true});
await fs.copyFile(path.join(root,'settings.yaml'),path.join(home,'settings.yaml'));
console.log(JSON.stringify({digest}));`);
  vi.stubEnv("DSH_BIN", bin);
  const makeBundle = async (name: string, prompt: string) => {
    const bundle = join(root, name); await mkdir(bundle);
    await writeFile(join(bundle, "settings.yaml"), `system-prompt:\n  personaSuffix: ${prompt}\nllm-pi-ai:\n  providers:\n    arsi-evaluator:\n      timeoutMs: 123\n      retryPolicy: { maxRetries: 0 }\n`);
    return bundle;
  };
  const model = { name: "test", endpoint: "http://example.invalid", provider: null, api: "openai-completions" };
  const environment = new LocalEnvironment(root, join(root, "runtime-cache"));
  const prepare = async (solver: DshSolver, name: string, execute = false) => {
    const output = join(root, name);
    const paths = { root: output, execution: join(output, "agent"), validation: join(output, "verifier"), products: join(output, "artifacts") };
    const signal = AbortSignal.timeout(30_000);
    const installation = await solver.runtimeInstallation(signal);
    expect(installation.commands).toEqual([]);
    const session = await environment.prepare({ image: null, workdir: ".", initialFiles: [], runtime: solver.requirements(), installation }, paths, executionAccess, signal);
    try {
      const context = { key: { runId: "run", unitId: name, attemptId: "one" }, paths, signal };
      const handle = await solver.prepare(session, context);
      try {
        const result = execute ? await handle.solve({ id: name, prompt: "Verify the configured model route" }, context) : null;
        const record = JSON.parse(await readFile(join(paths.execution, "installation.json"), "utf8"));
        const launcher = await readFile(join(record.home, "dsh-launcher.js"), "utf8");
        const patch = await readFile(join(record.home, "model.patch.yaml"), "utf8");
        return { record, launcher, patch, result };
      } finally { await handle.dispose?.(signal); }
    } finally { await session.dispose(new AbortController().signal); }
  };
  return { root, bin, makeBundle, model, prepare };
}

test("local DSH is reused with no install commands, isolating writable homes", async () => {
 const f=await setup(); const bundle=await f.makeBundle("a","candidate-a");
 const solver=new DshSolver(bundle,f.model,{value:"",reference:null},undefined,{environmentName:"local"});
 const first=await f.prepare(solver,"task-a");
 const repeated=await f.prepare(solver,"task-b");
 expect(first.record.home).not.toBe(repeated.record.home);
 await expect(readFile(join(first.record.home,"dsh-launcher.js"))).rejects.toMatchObject({code:"ENOENT"});
 expect(first.launcher).toContain(JSON.stringify(f.bin));
 expect(first.record.harness.actualVersion).toBe("0.1.6-alpha.2");
},60000);

test("DSH retains user state only in an explicitly configured persistent home", async () => {
  const f = await setup();
  const home = join(f.root, "persistent");
  const solver = new DshSolver(await f.makeBundle("a", "candidate-a"), f.model, { value: "", reference: null },
    undefined, { environmentName: "local", dshhome: home });
  const first = await f.prepare(solver, "first");
  await writeFile(join(home, "user-state"), "retained");
  const second = await f.prepare(solver, "second");
  expect(first.record.home).toBe(await realpath(home));
  expect(second.record.home).toBe(first.record.home);
  expect(await readFile(join(home, "user-state"), "utf8")).toBe("retained");
}, 60_000);

test("DSH receives the model route through an explicit patch without replacing candidate settings", async () => {
  const f = await setup();
  await writeFile(f.bin, `import fs from 'node:fs';import path from 'node:path';import {parse} from ${JSON.stringify(import.meta.resolve("yaml"))};
if(process.argv.includes('--version'))console.log('0.1.6-alpha.2');
else {
  for await(const chunk of process.stdin){}
  const patches=process.argv.flatMap((arg,i)=>arg==='--patch'?parse(fs.readFileSync(process.argv[i+1],'utf8')):[]);
  const model=patches.find(entry=>entry.id==='agent-default-model')?.config;
  const provider=patches.find(entry=>entry.id==='llm-pi-ai')?.config.providers[model?.provider];
  if(model?.provider!=='arsi-evaluator'||model.model!=='test'||!provider?.baseURL?.startsWith('http://127.0.0.1:')||!process.env[provider?.apiKeyEnv]||process.env[provider.apiKeyEnv]==='route-secret')throw Error('Configured model route was not applied');
  if(provider?.models?.find(entry=>entry.id===model.model)?.contextWindow!==327680)throw Error('Configured model context window was not applied');
  if(!fs.readFileSync(path.join(process.env.DSH_HOME,'settings.yaml'),'utf8').includes('candidate-a'))throw Error('Candidate settings were replaced');
  const response=await fetch(provider.baseURL+'/chat/completions',{
    method:'POST',headers:{authorization:'Bearer '+process.env[provider.apiKeyEnv]},body:JSON.stringify({model:model.model}),
  });
  if(!response.ok)throw Error('Model request failed');
  await response.json();
  const emit=event=>console.log(JSON.stringify(event));
  emit({type:'session',sessionId:'route',cwd:process.cwd()});
  emit({type:'status',phase:'turn_start',turn:1});
  emit({type:'status',phase:'step_start',turn:1,step:1});
  emit({type:'status',phase:'step_end',turn:1,step:1});
  emit({type:'status',phase:'turn_end',turn:1,reason:{kind:'completed'}});
  emit({type:'final',text:'configured route applied'});
}
`);
  const bundle = await f.makeBundle("model-route", "candidate-a");
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions" || request.headers.authorization !== "Bearer route-secret")
      return response.writeHead(403).end();
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 8 } } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No fixture port");
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    const solver = new DshSolver(bundle, { ...f.model, endpoint, contextWindow: 327680 },
      { value: "route-secret", reference: null }, undefined, { environmentName: "local" });
    const result = await f.prepare(solver, "model-route", true);
    expect(result.result?.finalText).toBe("configured route applied");
    const counts = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0, reasoningTokens: 8 };
    expect(result.result?.usage).toEqual({ ...counts, modelUsage: { test: counts } });
    expect(result.patch).not.toContain("route-secret");
    expect(result.patch).toContain(endpoint);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 60000);

test("Docker keeps its install recipe and ignores host DSH_BIN", async () => {
 const f=await setup(); const bundle=await f.makeBundle("a","a");
 fixture.version = "0.2.2-rc.1";
 vi.stubEnv("DSH_BIN",join(f.root,"missing.js"));
 const solver=new DshSolver(bundle,f.model,{value:"",reference:null},undefined,{environmentName:"docker"});
 try {
  const recipe=await solver.runtimeInstallation(AbortSignal.timeout(15000));
  expect(recipe.commands.some(command=>command.executable==="npm"&&command.args[0]==="ci")).toBe(true);
 } finally {
  fixture.version = "0.1.6-alpha.2";
  await solver.dispose();
 }
});
