import { createServer } from "node:http";
import { buffer, text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { startTiming } from "../request-timing.mjs";

const routes = {
  "openai-completions": ["/chat/completions"],
  "openai-responses": ["/responses"],
  "anthropic-messages": ["/messages", "/messages/count_tokens"],
};
const requestHeaders = ["accept", "anthropic-beta", "anthropic-version", "content-type", "user-agent"];
const responseHeaders = ["content-type", "retry-after", "request-id"];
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

// CLI stdout belongs to the native agent. Short, framed diagnostics travel over
// stderr, outside the CLI protocol. The parent strips frames before redaction.
function reportRequest(snapshot) {
  if (!process.stderr.writableNeedDrain) process.stderr.write("\x1eARSI1" + JSON.stringify(snapshot) + "\x1f");
}

const nonempty = value => typeof value === "string" && value.length > 0;

function observeResponse(timing, anthropic) {
  let failed = false, truncated = false;
  let usage;
  function inspect(event) {
    if (!event || typeof event !== "object") return false;
    const current = event.usage ?? event.message?.usage ?? event.response?.usage;
    if (current && typeof current === "object") usage = { ...usage, ...current };
    if (event.error || event.type === "error" || event.type === "response.failed") failed = true;
    if (event.delta?.stop_reason === "max_tokens" || event.stop_reason === "max_tokens" ||
        (event.response ?? event).incomplete_details?.reason === "max_output_tokens") truncated = true;
    let reasoning = false, text = false, tool = false;
    if (Array.isArray(event.choices)) for (const choice of event.choices) {
      if (choice?.finish_reason === "length") truncated = true;
      const delta = choice?.delta;
      if (!delta) continue;
      reasoning ||= nonempty(delta.reasoning_content) || nonempty(delta.reasoning);
      text ||= nonempty(delta.content) || nonempty(delta.refusal);
      tool ||= nonempty(delta.function_call?.arguments) || (Array.isArray(delta.tool_calls) &&
        delta.tool_calls.some(call => nonempty(call?.function?.arguments)));
    }
    if (event.type === "content_block_delta") {
      reasoning = nonempty(event.delta?.thinking);
      text = nonempty(event.delta?.text);
      tool = nonempty(event.delta?.partial_json);
    } else if (nonempty(event.delta)) {
      reasoning = event.type === "response.reasoning_text.delta" || event.type === "response.reasoning_summary_text.delta";
      text = event.type === "response.output_text.delta" || event.type === "response.refusal.delta";
      tool = event.type === "response.function_call_arguments.delta" || event.type === "response.custom_tool_call_input.delta";
    }
    timing.chunk(reasoning, text, tool);
    return reasoning || text || tool;
  }
  return {
    inspect,
    finish(status) {
      const input = usage?.prompt_tokens ?? usage?.input_tokens;
      const read = usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens;
      const write = usage?.cache_creation_input_tokens;
      timing.finish(failed && status === "completed" ? "error" : status, {
        inputTokens: anthropic && Number.isSafeInteger(input) ? input + (read ?? 0) + (write ?? 0) : input,
        outputTokens: usage?.completion_tokens ?? usage?.output_tokens,
        cachedTokens: read, cacheWriteTokens: write, truncated,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens,
      });
    },
  };
}

// Raw proxy routes used to have no parser. Inspect a bounded prefix without
// buffering the body or changing bytes, backpressure, frame order or errors.
function firstOutput(inspect) {
  let remaining = 64 * 1024;
  const decoder = new TextDecoder();
  let pending = "";
  const delimiter = /\r?\n\r?\n/gu;
  return new Transform({
    transform(chunk, _encoding, done) {
      if (remaining > 0) {
        try {
          // An opaque event may arrive one byte at a time. Only revisit a
          // possible split CRLF boundary, never rescan the accumulated prefix.
          delimiter.lastIndex = Math.max(0, pending.length - 3);
          pending += decoder.decode(chunk.subarray(0, remaining), { stream: true });
          remaining -= chunk.length;
          let boundary;
          while ((boundary = delimiter.exec(pending))) {
            const frame = pending.slice(0, boundary.index);
            pending = pending.slice(boundary.index + boundary[0].length);
            delimiter.lastIndex = 0;
            const data = frame.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n").trim();
            if (!data || data === "[DONE]") continue;
            try { if (inspect(JSON.parse(data))) { remaining = 0; break; } }
            catch { /* Unknown provider events remain opaque. */ }
          }
        } catch { remaining = 0; }
        if (remaining <= 0) pending = "";
      }
      done(null, chunk);
    },
  });
}

export async function startModelRelay({ api, baseUrl, reportObservations = false, observeModelRequest = reportObservations ? reportRequest : undefined, apiKey, token, maxTokens, disableBuiltinTools = false, disableMcp = false, isMcpTool = name => name.startsWith("mcp__"), disableHostedSearch = false, disableWebFetch = false, completeWebTools, captureUsage = false, maxModelCalls }) {
  const anthropic = api === "anthropic-messages";
  const base = anthropic && !baseUrl.endsWith("/v1") ? baseUrl + "/v1" : baseUrl;
  const totals = { inputTokens: 0, outputTokens: 0, reported: false };
  let messagesAuthHeader = "x-api-key";
  let modelCalls = 0;
  const server = createServer(async (request, response) => {
    const authorized = request.headers.authorization === "Bearer " + token
      || (anthropic && request.headers["x-api-key"] === token);
    if (!authorized) return response.writeHead(401).end();
    const url = URL.parse(request.url, "http://localhost");
    const route = routes[api]?.find(path => url?.pathname === "/v1" + path);
    if (request.method !== "POST" || !route) return response.writeHead(404).end();
    const controller = new AbortController();
    response.once("close", () => { if (!response.writableFinished) controller.abort(); });
    let timing, observation;
    try {
      const counted = route !== "/messages/count_tokens" && maxModelCalls !== undefined;
      if (counted && modelCalls >= maxModelCalls) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: {
          type: "invalid_request_error", code: "MAX_TURNS_EXCEEDED", message: `The configured maxTurns limit (${maxModelCalls}) was reached` } }));
        return;
      }
      const headers = new Headers();
      for (const name of requestHeaders) {
        const value = request.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      let body = request;
      let guard;
      let observeSearchResponse;
      if (disableBuiltinTools || disableHostedSearch || disableWebFetch || completeWebTools ||
          (maxTokens !== undefined && route !== "/messages/count_tokens")) {
        const payload = JSON.parse(await text(request));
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
          const observe = await completeWebTools(payload, controller.signal);
          if (api === "openai-responses") observeSearchResponse = observe;
        }
        body = JSON.stringify(payload);
      } else if (anthropic) {
        // A rejected Messages request can be replayed with the other auth header.
        body = await buffer(request);
      }
      if (counted) modelCalls++;
      let upstream;
      try {
        let authHeader = anthropic ? messagesAuthHeader : "authorization";
        let retryStart;
        const send = async () => {
          headers.set(authHeader, authHeader === "authorization" ? "Bearer " + apiKey : apiKey);
          if (route !== "/messages/count_tokens" && observeModelRequest) {
            timing = startTiming("relay", observeModelRequest, timing ? {
              retryOf: timing.id, retryWaitMs: Math.round((performance.now() - retryStart) * 1000) / 1000,
            } : {});
            observation = observeResponse(timing, anthropic);
          }
          const result = await fetch(base + route + url.search, {
            method: "POST", headers, body, duplex: "half", redirect: "error", signal: controller.signal,
          });
          const sse = result.headers.get("content-type")?.includes("text/event-stream");
          const parsed = guard || captureUsage || (result.ok && observeSearchResponse);
          timing?.headers(result.status, sse ? parsed ? "events" : "prefix" : "none");
          return result;
        };
        upstream = await send();
        if (anthropic && upstream.status === 401) {
          observation?.finish("error");
          retryStart = performance.now();
          await upstream.body?.cancel();
          headers.delete(authHeader);
          authHeader = authHeader === "x-api-key" ? "authorization" : "x-api-key";
          upstream = await send();
        }
        if (anthropic && upstream.ok) messagesAuthHeader = authHeader;
      } catch (error) {
        if (counted) modelCalls--;
        throw error;
      }
      if (!upstream.ok) {
        if (counted) modelCalls--;
        observeSearchResponse = undefined;
      }
      for (const name of responseHeaders) {
        const value = upstream.headers.get(name);
        if (value !== null) response.setHeader(name, value);
      }
      response.writeHead(upstream.status);
      if (upstream.body && (guard || captureUsage || observeSearchResponse) && upstream.headers.get("content-type")?.includes("text/event-stream")) {
        let pending = "";
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        let usage;
        let held;
        const commitUsage = () => {
          if (!captureUsage || !usage) return;
          const input = usage.prompt_tokens ?? usage.input_tokens;
          const output = usage.completion_tokens ?? usage.output_tokens;
          if (Number.isSafeInteger(input) && Number.isSafeInteger(output)) {
            totals.reported = true;
            totals.inputTokens += input + (anthropic ? (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0);
            totals.outputTokens += output;
          }
        };
        const inspect = frame => {
          const data = frame.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n").trim();
          if (!data || data === "[DONE]") return;
          let event;
          try { event = JSON.parse(data); } catch (error) { if (guard) throw error; return; }
          observation?.inspect(event);
          observeSearchResponse?.(event);
          if (guard?.inspect(event)) held ??= [];
          const current = event.usage ?? event.message?.usage ?? event.response?.usage;
          if (current) usage = { ...usage, ...current };
        };
        const inspector = new Transform({
          transform(chunk, _encoding, callback) {
            try {
              pending += decoder.decode(chunk, { stream: true });
              let boundary;
              while ((boundary = /\r?\n\r?\n/u.exec(pending))) {
                const end = boundary.index + boundary[0].length;
                const frame = pending.slice(0, end);
                pending = pending.slice(end);
                inspect(frame);
                if (held) held.push(frame);
                else this.push(frame);
              }
              callback();
            } catch (error) { callback(error); }
          },
          flush(callback) {
            try { pending += decoder.decode(); inspect(pending); guard?.finish();
              if (held) for (const line of held) this.push(line);
              this.push(pending); commitUsage(); callback(); }
            catch (error) { callback(error); }
          },
        });
        await pipeline(upstream.body, inspector, response, { signal: controller.signal });
      }
      else if (upstream.body && (guard || observeSearchResponse) && upstream.headers.get("content-type")?.includes("application/json")) {
        const payload = await upstream.text();
        const event = JSON.parse(payload);
        observation?.inspect(event);
        observeSearchResponse?.(event);
        guard?.inspect(event);
        guard?.finish();
        response.end(payload);
      }
      else if (upstream.body && observation && upstream.headers.get("content-type")?.includes("text/event-stream")) {
        await pipeline(upstream.body, firstOutput(observation.inspect), response, { signal: controller.signal });
      }
      else if (upstream.body) await pipeline(upstream.body, response, { signal: controller.signal });
      else response.end();
      observation?.finish(upstream.ok ? "completed" : "error");
    } catch {
      observation?.finish(controller.signal.aborted ? "cancelled" : "error");
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "Model relay could not reach its upstream" } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    endpoint: "http://127.0.0.1:" + server.address().port + "/v1",
    usage() { return totals.reported ? { inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, totalTokens: totals.inputTokens + totals.outputTokens } : {}; },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
