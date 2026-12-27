import { dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, appendFile, cp, mkdir, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fetchWeb, startSearchMcp } from "../../../infrastructure/network/web-search.mjs";

// Native credentials must only be staged in a fresh home. Its parent is
// provided by the environment and may be shared by multiple task users.
export async function createCliHome(home) {
  await mkdir(home, { mode: 0o700 });
  // Direct launcher invocation (without a prepared environment) must not use
  // the caller's own XDG directories or temp files.
  if (process.env.HOME !== home || !process.env.XDG_CONFIG_HOME || !process.env.XDG_DATA_HOME ||
      !process.env.XDG_CACHE_HOME || !process.env.XDG_STATE_HOME || !process.env.TMPDIR) {
    const tmp = join(home, "tmp");
    Object.assign(process.env, {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    });
  }
  const { XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR } = process.env;
  const disk = dirname(TMPDIR);
  if (disk !== home) await mkdir(disk, { mode: 0o700 });
  for (const directory of [XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR])
    await mkdir(directory, { mode: 0o700 });
}

// The package snapshot has a stable layout. Each CLI reads its own user file names.
export async function stageHomeFiles(files, root, format = "md") {
  for (const file of files ?? []) {
    const match = /^subagents\/([a-zA-Z0-9][\w-]{0,63})\/agent\.(toml|md)$/u.exec(file.path);
    const instruction = /^instructions\/([A-Z]+\.md)$/u.exec(file.path);
    let path;
    if (instruction) path = join(root, instruction[1]);
    else if (match && match[2] === (format === "toml" ? "toml" : "md")) {
      path = format === "nested" ? join(root, "agents", match[1], "agent.md")
        : join(root, "agents", match[1] + "." + format);
    } else throw Error("Invalid native home file");
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, Buffer.from(file.data, "base64"), { flag: "wx", mode: 0o600 });
  }
}

async function hasSkill(directory) {
  try { return (await stat(join(directory, "SKILL.md"))).isFile(); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

// Task paths are inside the solve environment. Each CLI receives its own
// attempt-local skill tree; installing a task never mutates the source bundle.
export async function stageSkills(directories, destination) {
  for (const directory of directories ?? []) {
    const candidates = await hasSkill(directory) ? [directory] : (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => join(directory, entry.name));
    for (const candidate of candidates) {
      if (!await hasSkill(candidate)) continue;
      await mkdir(destination, { recursive: true });
      await cp(candidate, join(destination, basename(candidate)), { recursive: true, force: false, errorOnExist: true });
    }
  }
}

export async function stageSolverSkills(skills, destination) {
  if (!skills?.length) return;
  await mkdir(destination, { recursive: true });
  const occupied = new Set((await readdir(destination)).map(name => name.toLowerCase()));
  for (const { name, text, files } of skills) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || occupied.has(name)) {
      throw new Error("Conflicting or invalid solver skill: " + name);
    }
    const root = join(destination, name);
    await mkdir(root, { mode: 0o700 });
    await writeFile(join(root, "SKILL.md"), text, { flag: "wx", mode: 0o600 });
    for(const file of files??[]){
      const parts=file.path.split("/");
      if (file.path !== "agents/openai.yaml" && !["scripts", "references", "assets"].includes(parts[0])
        || parts.some(p => !p || p === "." || p === ".." || /[:\\]/u.test(p))) throw new Error("Invalid skill asset");
      const base=join(root,...parts.slice(0,-1));
      await mkdir(base,{recursive:true});
      await writeFile(join(base,parts.at(-1)),Buffer.from(file.data,"base64"),{flag:"wx",mode:file.executable?0o700:0o600});
    }
    occupied.add(name);
  }
}

export async function taskServers(input, nativeSearchUsesExa = false, fetchPage, configuredNames) {
  const policy = input.toolPolicy ?? {};
  if (policy.mcp === "disabled") return { servers: [] };
  const servers = [...(input.mcpServers ?? [])];
  const network = input.fetchNetwork;
  if (policy.webFetch === "disabled" || network === "none" || network === "model-api") fetchPage = undefined;
  else if (!fetchPage && network !== undefined) fetchPage = (url, signal) => fetchWeb(url, network?.allowedHosts, signal);
  if (policy.tools === "none" || policy.webSearch === "disabled" && !fetchPage) return { servers };
  const reserved = new Set([...servers.map(server => server.name), ...(configuredNames ? await configuredNames() : [])]);
  let name = "evaluator-search";
  while (reserved.has(name)) name += "-fallback";
  const record = input.outputDir ? async event => {
    await mkdir(input.outputDir, { recursive: true });
    const fetch = event.operation === "fetch";
    await appendFile(join(input.outputDir, fetch ? "web-fetch.jsonl" : "web-search.jsonl"),
      JSON.stringify({ tool: name + (fetch ? "/web_fetch" : "/web_search"), ...event }) + "\n", { mode: 0o600 });
  } : undefined;
  const search = await startSearchMcp(policy, record, fetchPage);
  servers.push({ name, transport: "http", url: search.url });
  return { servers, close: search.close, completeWebTools:
    nativeWebFallback(search.url, name, record, nativeSearchUsesExa ? "exa" : "native", Boolean(fetchPage), policy.webSearch !== "disabled") };
}

// A few CLIs expose web tools as model functions but have no post-tool hook.
// Complete the actual tool result on the next model turn, also for child agents.
// Keep the original result in the native transcript and reuse results on retries.
export function nativeWebFallback(url, serverName, record, nativeBackend = "native", fetchEnabled = false, searchEnabled = true) {
  const nativeOperation = name => searchEnabled && /^(?:web_?search|search_web)$/iu.test(name) ? "web_search"
    : fetchEnabled && /^(?:web_?fetch|fetchurl)$/iu.test(name) ? "web_fetch" : undefined;
  const supplementary = (name, operation) => name === "mcp__" + serverName + "__" + operation || name === serverName + "_" + operation;
  const completed = new Map();
  const recorded = new Set();
  const pendingResponses = new Map();
  return async (payload, signal) => {
    const nameOf = tool => tool?.function?.name ?? tool?.name;
    if (!payload.previous_response_id && Array.isArray(payload.tools)) {
      const native = new Set(payload.tools.map(tool => nativeOperation(nameOf(tool))).filter(Boolean));
      if (native.size) payload.tools = payload.tools.filter(tool => ![...native].some(operation => supplementary(nameOf(tool), operation)));
    }
    const previous = pendingResponses.get(payload.previous_response_id);
    // Some gateways require the original model alias to route an output-only continuation.
    if (payload.model === undefined && previous?.model !== undefined) payload.model = previous.model;
    const calls = new Map(previous?.calls);
    const remember = (id, name, args) => {
      if (!id) return;
      calls.delete(id);
      // Qwen dispatches a deferred web_fetch through tool_call and replies with the outer ID.
      const deferredFetch = fetchEnabled && name === "tool_call";
      const operation = deferredFetch ? "web_fetch" : nativeOperation(name);
      if (!operation) return;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { return; }
      }
      if (deferredFetch) {
        if (args?.name !== "web_fetch") return;
        name = args.name;
        args = args.arguments;
      }
      const value = operation === "web_fetch" ? args?.url : args?.query ?? args?.search_query;
      if (typeof value !== "string" || !value.trim()) return;
      if (Object.keys(args).some(key => /domain|site|filter/iu.test(key) && args[key]?.length)) return;
      calls.set(id, { name, value, operation });
    };
    const complete = async (block, field, id, failed) => {
      const call = calls.get(id);
      if (!call) return;
      const { name, value, operation } = call;
      const isFetch = operation === "web_fetch";
      const content = block[field];
      const original = Array.isArray(content) ? content.map(part => part?.text ?? JSON.stringify(part)).join("\n")
        : typeof content === "string" ? content : JSON.stringify(content ?? "");
      // Only use addresses present in the native tool output. An error can
      // itself contain a help URL, so HTTP/tool errors still need a fallback.
      const nativeError = failed || /^(?:error|failed|HTTP\s+[45]\d{2}\b|\{\s*"(?:error|isError)")|tool_(?:auth|request_failed)|unauthorized|no (?:search )?results/iu.test(original.trimStart());
      const urls = nativeError ? [] : [...original.matchAll(/(?:\bURL:\s*|"(?:url|link)"\s*:\s*"|\]\()(https?:\/\/[^\s<>"\\)]+)/giu)]
        .map(match => URL.parse(match[1])).filter(link => link && !link.username && !link.password);
      const usable = isFetch ? !nativeError && original.trim().length > 0 : urls.length > 0;
      const key = JSON.stringify([id, operation, value]);
      if (record && !recorded.has(key)) {
        recorded.add(key);
        await record({ tool: name, origin: "native", backend: isFetch ? "native" : nativeBackend,
          ...(isFetch ? { operation: "fetch" } : {}),
          ...(usable ? (isFetch ? {} : { sources: [...new Set(urls.map(link => link.href))].map(url => ({ url })) })
            : { failure: nativeError ? "native tool returned an error" : "native tool returned no content" }) });
      }
      if (usable) return;
      let pending = completed.get(key);
      if (!pending) {
        pending = (async () => {
          const response = await fetch(url, { method: "POST", signal, redirect: "error",
            headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1,
              method: "tools/call", params: { name: operation, arguments: isFetch ? { url: value } : { query: value } } }) });
          if (!response.ok) throw Error("Supplementary web tool returned HTTP " + response.status);
          const reply = await response.json();
          const content = reply.result?.content?.[0]?.text;
          if (typeof content !== "string") throw Error("Supplementary web tool returned no result");
          if (reply.result.isError) return "Supplementary web tool failed: " + content;
          if (isFetch) return content;
          const found = JSON.parse(content);
          return JSON.stringify({ backend: found.backend, sources: found.results });
        })();
        completed.set(key, pending);
      }
      try {
        const extra = "\nSupplementary web " + (isFetch ? "fetch: " : "search: ") + await pending;
        if (typeof block[field] === "string") block[field] += extra;
        else if (Array.isArray(block[field])) block[field].push({ type: field === "output" ? "input_text" : "text", text: extra });
      } catch (error) {
        completed.delete(key);
        signal.throwIfAborted();
        throw error;
      }
    };
    for (const message of Array.isArray(payload.messages) ? payload.messages : []) {
      if (message.role === "assistant") {
        for (const call of message.tool_calls ?? []) remember(call.id, call.function?.name, call.function?.arguments);
        for (const block of Array.isArray(message.content) ? message.content : []) {
          if (block.type === "tool_use") remember(block.id, block.name, block.input);
        }
      } else if (message.role === "tool") await complete(message, "content", message.tool_call_id, false);
      else if (message.role === "user" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === "tool_result") await complete(block, "content", block.tool_use_id, block.is_error);
        }
      }
    }
    for (const item of Array.isArray(payload.input) ? payload.input : []) {
      if (item.type === "function_call") remember(item.call_id, item.name, item.arguments);
      else if (item.type === "function_call_output") {
        await complete(item, "output", item.call_id, false);
        calls.delete(item.call_id);
      }
    }
    // Responses clients can send only an output on the next HTTP request.
    // Associate model-emitted calls with their response so parallel agents stay independent.
    return event => {
      if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
        remember(event.item.call_id, event.item.name, event.item.arguments);
      }
      const result = event.response ?? event;
      if (!result.id || !(event.type === "response.completed" || event.object === "response")) return;
      for (const item of result.output ?? []) {
        if (item.type === "function_call") remember(item.call_id, item.name, item.arguments);
      }
      if (calls.size) pendingResponses.set(result.id, { model: payload.model, calls: new Map(calls) });
    };
  };
}

export function nativeMcpConfig(servers) {
  return { mcpServers: Object.fromEntries(servers.map(({ name, transport, url, command, args }) => [name, transport==="stdio"?{type:transport,command,args}:{ type: transport, url }])) };
}

// Only use the selected CLI and an attempt-local home. Do not forward model credentials to installers.
export async function stagePlugins(files, home) {
  if (!files?.length) return [];
  const paths = new Map();
  const root=join(home,"solver-plugins");
  await mkdir(root,{mode:0o700});
  for (const {path,data,executable} of files) {
    const [group,id,...parts]=path.split("/");
    if(group!=="plugins" || !/^[a-zA-Z0-9][\w.-]*$/u.test(id) || !parts.length ||
       parts.some(part=>!part || part===".." || part==="." || /[:\\\0]/u.test(part)))
      throw new TypeError("Invalid plugin path");
    const dir=join(root,id);
    const dest=join(dir,...parts);
    await mkdir(dirname(dest),{recursive:true,mode:0o700});
    await writeFile(dest,Buffer.from(data,"base64"),{flag:"wx",mode:executable?0o700:0o600});
    paths.set(id,{id,dir});
  }
  return Array.from(paths.values());
}

export function pluginCommand(home,executable,prefix,extra={}) {
  const env={HOME:home,USERPROFILE:home,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
    XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME,XDG_DATA_HOME:process.env.XDG_DATA_HOME,XDG_CACHE_HOME:process.env.XDG_CACHE_HOME,
    XDG_STATE_HOME:process.env.XDG_STATE_HOME,TMPDIR:process.env.TMPDIR,TMP:process.env.TMP,TEMP:process.env.TEMP,
    CI:"1",NO_COLOR:"1",...extra};
  return async (...args)=>{
    try {
      return (await promisify(execFile)(executable,[...prefix,...args],{cwd:home,env,windowsHide:true,timeout:60000,maxBuffer:1024*1024})).stdout;
    } catch(error) {
      const reason=error.stderr?.includes("not available in this build")?"plugin marketplaces are disabled in this build":"check the plugin manifest and CLI version";
      throw new Error("Native plugin installation failed ("+args.slice(0,2).join(" ")+"): "+reason);
    }
  };
}

export async function localMarketplace(plugins,home,codex=false){
  const root=join(home,"solver-plugins");
  const file=codex?".agents/plugins":".claude-plugin";
  await mkdir(join(root,file),{recursive:true,mode:0o700});
  const entries=plugins.map(({id})=>({
    name:id,source:codex?{source:"local",path:"./"+id}:"./"+id,
    ...(codex?{policy:{installation:"AVAILABLE",authentication:"ON_INSTALL"},category:"Productivity"}:{})
  }));
  await writeFile(join(root,file,"marketplace.json"),JSON.stringify({name:"evaluator",...(!codex?{owner:{name:"Evaluator"}}:{}),plugins:entries}),{flag:"wx",mode:0o600});
  return root;
}
