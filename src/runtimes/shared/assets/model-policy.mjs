import { startModelRelay } from "./model-relay.mjs";

function restrictBuiltinTools(payload, isMcpTool) {
  const allowed = new Set();
  const tools = (payload.tools ?? []).filter(tool => {
    const name = tool.function?.name ?? tool.name;
    if (typeof name !== "string" || !isMcpTool(name)) return false;
    if (tool.type === "namespace") {
      tool.tools = (tool.tools ?? []).filter(member => member.type === "function" && typeof member.name === "string");
      if (!tool.tools.length) return false;
      for (const member of tool.tools) allowed.add(name + "." + member.name);
    } else {
      if (tool.type !== undefined && tool.type !== "function" && tool.type !== "custom") return false;
      allowed.add(name);
      // MCP tools must be directly callable even when the CLI normally defers
      // them behind a built-in tool discovery function.
      delete tool.defer_loading;
    }
    return true;
  });
  if (tools.length) payload.tools = tools;
  else {
    delete payload.tools;
    delete payload.parallel_tool_calls;
  }
  delete payload.tool_choice;
  delete payload.functions;
  delete payload.function_call;
  return allowed;
}

// Chat Completions can split function names across SSE chunks. Hold tool events
// until the entire name has been checked against this request's declarations.
function toolResponseGuard(allowed) {
  const fragments = new Map();
  let seen = false;
  function check(name) {
    seen = true;
    if (!allowed.has(name)) throw Error("Model returned a tool that was not offered");
  }
  function inspectItem(item) {
    if (!item) return;
    if (item.type === "function_call" || item.type === "tool_use") {
      check(item.namespace ? item.namespace + "." + item.name : item.name);
    } else if (item.type === "server_tool_use" || item.type?.endsWith("_call")) {
      check(undefined);
    }
  }
  return {
    inspect(event) {
      for (const choice of event.choices ?? []) {
        if (choice.delta?.function_call || choice.message?.function_call) check(undefined);
        for (const call of choice.message?.tool_calls ?? []) check(call.function?.name);
        for (const call of choice.delta?.tool_calls ?? []) {
          seen = true;
          const key = (choice.index ?? 0) + ":" + (call.index ?? 0);
          fragments.set(key, (fragments.get(key) ?? "") + (call.function?.name ?? ""));
        }
      }
      inspectItem(event.content_block);
      inspectItem(event.item);
      for (const item of event.output ?? event.response?.output ?? event.content ?? []) inspectItem(item);
      return seen;
    },
    finish() { for (const name of fragments.values()) check(name); },
  };
}

// Only configured evaluation constraints may change a native request.
export function startPolicyRelay({ maxTokens, disableBuiltinTools = false, disableMcp = false,
  isMcpTool = name => name.startsWith("mcp__"), disableHostedSearch = false, disableWebFetch = false,
  completeWebTools, maxModelCalls, ...options }) {
  let calls = 0;
  const api = options.api;
  async function prepare(body, route, signal) {
    const counted = route !== "/messages/count_tokens" && maxModelCalls !== undefined;
    if (counted && calls >= maxModelCalls) return { reject: {
      type: "invalid_request_error", code: "MAX_TURNS_EXCEEDED",
      message: `The configured maxTurns limit (${maxModelCalls}) was reached`,
    } };
    if (counted) calls++;
    let guard;
    let observeSearchResponse;
    if (disableBuiltinTools || disableHostedSearch || disableWebFetch || completeWebTools ||
        (maxTokens !== undefined && route !== "/messages/count_tokens")) {
      const payload = JSON.parse(body.toString("utf8"));
      const original = JSON.stringify(payload);
      if (maxTokens !== undefined && route !== "/messages/count_tokens") {
        const key = api === "openai-responses" ? "max_output_tokens" : api === "openai-completions" && payload.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
        delete payload.max_tokens;
        delete payload.max_completion_tokens;
        delete payload.max_output_tokens;
        payload[key] = maxTokens;
      }
      if (disableBuiltinTools || disableHostedSearch) {
        // Suppress standard hosted search when the task disallows it. Deployment routes
        // must honor the request tool declarations rather than injecting automatic web access.
        delete payload.web_search_options;
        if (payload.extra_body) delete payload.extra_body.web_search_options;
      }
      if (disableBuiltinTools) {
        guard = toolResponseGuard(restrictBuiltinTools(payload, name => !disableMcp && isMcpTool(name)));
      } else if (disableHostedSearch || disableWebFetch) {
        const blocked = tool => {
          const name = tool?.function?.name ?? tool?.name;
          return (disableHostedSearch && (/^web_search(?:$|_)/u.test(tool?.type) || /^(?:web_?search|search_web)$/iu.test(name)))
            || (disableWebFetch && (/^web_fetch(?:$|_)/u.test(tool?.type) || /^(?:web_?fetch|fetchurl)$/iu.test(name)));
        };
        if (Array.isArray(payload.tools)) payload.tools = payload.tools.filter(tool => !blocked(tool));
        if (Array.isArray(payload.functions)) payload.functions = payload.functions.filter(tool => !blocked(tool));
        if (blocked(payload.tool_choice)) delete payload.tool_choice;
        if (blocked(payload.function_call)) delete payload.function_call;
      }
      if (completeWebTools && !disableBuiltinTools && route !== "/messages/count_tokens") {
        const observe = await completeWebTools(payload, signal);
        if (api === "openai-responses") observeSearchResponse = observe;
      }
      const updated = JSON.stringify(payload);
      if (updated !== original) body = Buffer.from(updated);
    }
    return {
      body,
      release() { if (counted) calls--; },
      ...(guard || observeSearchResponse ? { filter: (stream, type) => checkedResponse(stream, type, guard, observeSearchResponse) } : {}),
    };
  }
  return startModelRelay({ ...options, prepare });
}

// Only an explicit tool policy holds tool events until validation succeeds.
async function* checkedResponse(stream, type, guard, observe) {
  const sse = type.includes("text/event-stream");
  if (!sse && !type.includes("json")) { yield* stream; return; }
  let pending = "";
  let held;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function inspect(frame) {
    const data = sse ? frame.split(/\r?\n/u).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5)).join("\n").trim() : frame;
    if (!data || data === "[DONE]") return;
    let event;
    try { event = JSON.parse(data); } catch (error) { if (guard) throw error; return; }
    observe?.(event);
    if (guard?.inspect(event)) held ??= [];
  }
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    if (!sse) continue;
    let boundary;
    while ((boundary = /\r?\n\r?\n/u.exec(pending))) {
      const end = boundary.index + boundary[0].length;
      const frame = pending.slice(0, end);
      pending = pending.slice(end);
      inspect(frame);
      if (held) held.push(frame);
      else yield frame;
    }
  }
  pending += decoder.decode();
  inspect(pending);
  guard?.finish();
  if (held) yield* held;
  if (pending) yield pending;
}
