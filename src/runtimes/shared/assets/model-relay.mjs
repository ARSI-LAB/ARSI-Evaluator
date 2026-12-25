import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { once } from "node:events";
import { createBrotliDecompress, createUnzip } from "node:zlib";
import { buffer } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import { randomInt, randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const routes = {
  "openai-completions": ["/chat/completions"],
  "openai-responses": ["/responses"],
  "anthropic-messages": ["/messages", "/messages/count_tokens"],
};

// Never forward transport headers or a client's local credentials.
function forwarded(headers) {
  const skip = new Set(["connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "cookie", "x-api-key", "api-key",
    ...(headers.connection ?? "").toLowerCase().split(",").map(name => name.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !skip.has(name)));
}

// Decoding is confined to a copy. Unsupported frames, parse errors and failed
// checkpoints must never change the stream delivered to the model client.
function observeResponse(upstream, inspect, prefixOnly) {
  const type = upstream.headers["content-type"] ?? "";
  const streaming = type.includes("text/event-stream");
  if (!streaming && (prefixOnly || !type.includes("json"))) return;
  let remaining = 64 * 1024;
  const delimiter = /\r?\n\r?\n/gu;
  const decoder = new TextDecoder();
  let pending = "";
  let disabled = false;
  const parse = data => {
    if (!data || data === "[DONE]") return;
    try { if (inspect(JSON.parse(data)) && prefixOnly) disabled = true; } catch { /* No usable counters in this event. */ }
  };
  function read(chunk) {
    if (disabled) return;
    delimiter.lastIndex = Math.max(0, pending.length - 3);
    if (prefixOnly && chunk) {
      chunk = chunk.subarray(0, remaining);
      remaining -= chunk.length;
    }
    pending += decoder.decode(chunk, { stream: !!chunk });
    if (streaming) {
      if (!chunk) pending += "\n\n";
      let boundary;
      while (!disabled && (boundary = delimiter.exec(pending))) {
        parse(pending.slice(0, boundary.index).split(/\r?\n/u).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5)).join("\n").trim());
        pending = pending.slice(delimiter.lastIndex);
        delimiter.lastIndex = 0;
      }
    } else if (!chunk) parse(pending);
    if (disabled || remaining === 0 || pending.length > 16 * 1024 * 1024) {
      pending = "";
      disabled = true;
    }
  }
  const encoding = upstream.headers["content-encoding"];
  const unzip = encoding === "br" ? createBrotliDecompress() :
    encoding === "gzip" || encoding === "deflate" ? createUnzip() : undefined;
  if (!unzip && encoding && encoding !== "identity") return;
  if (unzip) unzip.on("data", read).on("error", () => { disabled = true; });
  return {
    write(chunk) {
      if (!unzip) read(chunk);
      else if (!disabled && !unzip.write(chunk) && unzip.writableLength > 4 * 1024 * 1024) {
        disabled = true;
        unzip.destroy();
      }
    },
    async finish() {
      if (unzip && !unzip.destroyed) {
        unzip.end();
        await finished(unzip).catch(() => { disabled = true; });
      }
      read();
    },
  };
}

// CLI stdout belongs to the native agent. Short, framed diagnostics travel over
// stderr, outside the CLI protocol. The parent strips frames before redaction.
function reportRequest(snapshot) {
  if (!process.stderr.writableNeedDrain) process.stderr.write("\x1eARSI1" + JSON.stringify(snapshot) + "\x1f");
}

const nonempty = value => typeof value === "string" && value.length > 0;

function observeTiming(timing, call) {
  let failed = false, truncated = false;
  function inspect(event) {
    if (!event || typeof event !== "object") return false;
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
      timing.finish(failed && status === "completed" ? "error" : status, {
        inputTokens: call.input, outputTokens: call.output, cachedTokens: call.details?.cacheReadTokens,
        cacheWriteTokens: call.details?.cacheWriteTokens, reasoningTokens: call.details?.reasoningTokens,
        costUsd: call.details?.costUsd, truncated,
      });
    },
  };
}

export async function startModelRelay({ api, baseUrl, apiKey, token, captureUsage = false, drainNonstream = false, onMessageUsage, outputDir, prepare,
  reportObservations = false, observeModelRequest = reportObservations ? reportRequest : undefined }) {
  // Standalone usage-only launchers ship just the relay, without the Tracer runtime.
  const { startTiming } = observeModelRequest ? await import("../request-timing.mjs") : {};
  const anthropic = api === "anthropic-messages";
  const base = anthropic && !baseUrl.endsWith("/v1") ? baseUrl + "/v1" : baseUrl;
  const group = () => ({ inputTokens: 0, outputTokens: 0, count: 0, details: new Map() });
  const totals = group();
  const models = new Map();
  function modelName(value) {
    if (typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/u.test(value) &&
        ![apiKey, token].some(secret => secret && value.includes(secret))) return value;
  }
  function update(group, call, input, output, details) {
    if (call.input === undefined) group.count++;
    group.inputTokens += input - (call.input ?? 0);
    group.outputTokens += output - (call.output ?? 0);
    for (const [key, value] of Object.entries(details)) {
      const field = group.details.get(key) ?? { count: 0, sum: 0 };
      const previous = call.details?.[key];
      if (previous === undefined) field.count++;
      field.sum += value - (previous ?? 0);
      group.details.set(key, field);
    }
  }
  function counts(group) {
    const { inputTokens, outputTokens } = group;
    const result = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    for (const [key, field] of group.details) {
      if (group.count === field.count && Number.isFinite(field.sum)) result[key] = field.sum;
    }
    return result;
  }
  let requests = 0;
  let reported = 0;
  let provisional = 0;
  const active = new Map();
  // Session closure and process exit share one grace period.
  let settleUntil;
  const remaining = () => Math.max(0, (settleUntil ?? Infinity) - performance.now());
  let finishing = false;
  let closed = false;
  function snapshot() {
    const result = { requests, reported, ...(provisional && { provisional }), usage: usage() };
    if (models.size) result.usage.modelUsage = Object.fromEntries([...models].map(([name, model]) => [name, counts(model)]));
    return result;
  }
  // The runner can be killed before it emits its final result. Persist only
  // counters, atomically, so a reader never sees a half-written snapshot.
  function checkpoint() {
    try { saveCheckpoint(); } catch { /* Best effort only. The in-memory ledger remains available. */ }
  }
  function saveCheckpoint() {
    if (!outputDir) return;
    const file = join(outputDir, "model-usage.json");
    const temp = file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify({ requests, reported, ...(provisional && { provisional }), usage: usage() }), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  }
  function providerUsage(event) {
    return event?.usage ?? event?.message?.usage ?? event?.response?.usage ?? event?.error?.usage;
  }
  function commit(call, usage, terminal = true) {
    if (closed || (call.terminal && !terminal)) return;
    const input = usage?.prompt_tokens ?? usage?.input_tokens;
    const output = usage?.completion_tokens ?? usage?.output_tokens;
    const read = anthropic ? usage?.cache_read_input_tokens ?? 0 : 0;
    const writeCount = anthropic ? usage?.cache_creation_input_tokens :
      usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_write_tokens;
    const written = anthropic ? writeCount ?? 0 : 0;
    if (![input, output, read, written].every(n => Number.isSafeInteger(n) && n >= 0)) return;
    const nextInput = totals.inputTokens - (call.input ?? 0) + input + read + written;
    const nextOutput = totals.outputTokens - (call.output ?? 0) + output;
    if (!Number.isSafeInteger(nextInput + nextOutput)) return;
    const details = { ...call.details };
    const cached = anthropic ? usage.cache_read_input_tokens :
      usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ?? usage.cached_input_tokens ?? usage.cached_tokens;
    const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ??
      usage.output_tokens_details?.thinking_tokens ?? usage.reasoning_output_tokens ?? usage.reasoning_tokens;
    const prompt = input + read + written;
    if (Number.isSafeInteger(cached) && cached >= 0 && cached <= prompt) details.cacheReadTokens = cached;
    if (Number.isSafeInteger(writeCount) && writeCount >= 0 && writeCount <= prompt) details.cacheWriteTokens = writeCount;
    if (Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= output) details.reasoningTokens = reasoning;
    if (Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0) details.costUsd = usage.cost_usd;
    update(totals, call, prompt, output, details);
    if (call.model) {
      const model = models.get(call.model) ?? group();
      update(model, call, prompt, output, details);
      models.set(call.model, model);
    }
    call.details = details;
    if (call.input === undefined && !terminal) provisional++;
    if (terminal && !call.terminal) {
      if (call.input !== undefined) provisional--;
      reported++;
    }
    call.terminal = terminal;
    call.input = input + read + written;
    call.output = output;
    checkpoint();
    if (terminal && onMessageUsage && modelName(call.messageId))
      onMessageUsage(call.messageId, { inputTokens: prompt, outputTokens: output, ...details });
  }
  function usage() {
    return reported + provisional ? counts(totals) : {};
  }
  function observeCall(call) {
    let usage;
    return event => {
      if (call.input === undefined) call.model ??= modelName(event?.model ?? event?.response?.model ?? event?.message?.model);
      call.messageId ??= event?.message?.id ?? event?.response?.id ?? event?.id;
      const current = providerUsage(event);
      if (!current) return;
      usage = anthropic ? { ...usage, ...current } : current;
      if (api === "openai-completions") {
        const terminal = !event.choices?.length || event.choices.every(choice => choice.finish_reason != null);
        commit(call, usage, terminal);
      } else if (anthropic) {
        const terminal = !event.type || event.type === "message" ||
          (event.type === "message_delta" && current.output_tokens !== undefined);
        commit(call, usage, terminal);
      } else if (!event.type || ["response.completed", "response.incomplete", "response.failed"].includes(event.type)) {
        commit(call, usage);
      }
    };
  }
  const server = createServer(async (request, response) => {
    const authorized = request.headers.authorization === "Bearer " + token
      || (anthropic && request.headers["x-api-key"] === token);
    if (!authorized) return response.writeHead(401).end();
    const url = URL.parse(request.url, "http://localhost");
    const route = routes[api]?.find(path => url?.pathname === "/v1" + path);
    if (request.method !== "POST" || !route) return response.writeHead(404).end();
    const controller = new AbortController();
    if (finishing) return response.writeHead(503).end();
    const done = Promise.withResolvers();
    active.set(controller, done.promise);
    const capture = captureUsage && route !== "/messages/count_tokens";
    const call = {};
    const downstream = new AbortController();
    let drain = false;
    let deadline;
    const cancel = () => {
      if (response.writableFinished) return;
      downstream.abort();
      // An ACP client can close an auxiliary stream as it exits after end_turn.
      // Only finish reading calls already dispatched to the provider. close()
      // still aborts immediately on explicit cancellation.
      const grace = settleUntil !== undefined ? remaining() : drain ? 5000 : 0;
      if (call.dispatched && grace > 0) deadline = setTimeout(() => controller.abort(), grace).unref();
      else controller.abort();
    };
    response.once("close", cancel);
    let policy, observation;
    try {
      const body = await buffer(request);
      policy = await prepare?.(body, route, controller.signal);
      if (policy?.reject) {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: policy.reject }));
        return;
      }
      const outgoing = policy?.body ?? body;
      if (capture) {
        try {
          const payload = JSON.parse(outgoing.toString("utf8"));
          call.model = modelName(payload?.model);
          drain = drainNonstream && !payload?.stream;
        }
        catch { /* The provider decides how to handle non-JSON requests. */ }
      }
      const headers = forwarded(request.headers);
      headers["content-length"] = outgoing.length;
      if (policy?.filter) headers["accept-encoding"] = "identity";
      if (anthropic && request.headers["x-api-key"] === token) headers["x-api-key"] = apiKey;
      else headers.authorization = "Bearer " + apiKey;
      if (controller.signal.aborted || closed) return;
      if (capture) {
        requests++;
        checkpoint();
      }
      const target = new URL(base + route + url.search);
      const timing = route !== "/messages/count_tokens" && startTiming?.("relay", observeModelRequest);
      if (timing) observation = observeTiming(timing, call);
      const upstream = await new Promise((resolve, reject) => {
        const send = target.protocol === "https:" ? httpsRequest : httpRequest;
        const req = send(target, { method: "POST", headers, signal: controller.signal }, resolve);
        req.on("error", reject);
        req.end(outgoing);
        call.dispatched = capture;
      });
      const status = upstream.statusCode;
      const ok = status >= 200 && status < 300;
      if (!ok) { policy?.release(); policy = undefined; }
      const streaming = upstream.headers["content-type"]?.includes("text/event-stream");
      if (timing) timing.headers(status, streaming ? capture ? "events" : "prefix" : "none");
      // Decode once. Timestamp output before the usage checkpoint and reuse its normalized counters.
      const account = capture ? observeCall(call) : undefined;
      const observer = (account || observation) && observeResponse(upstream, event => {
        const output = observation?.inspect(event);
        account?.(event);
        return output;
      }, !capture);
      const filter = ok && policy?.filter;
      if (filter && upstream.headers["content-encoding"] && upstream.headers["content-encoding"] !== "identity") {
        upstream.destroy();
        throw Error("Cannot validate encoded tool output");
      }
      response.statusCode = status;
      for (const [name, value] of Object.entries(forwarded(upstream.headers))) response.setHeader(name, value);
      if (!filter && !response.destroyed) response.flushHeaders();
      async function* passthrough() {
        for await (const chunk of upstream) {
          if (observer) observer.write(chunk);
          yield chunk;
        }
        if (observer) await observer.finish();
      }
      const output = filter ? filter(passthrough(), upstream.headers["content-type"] ?? "") : passthrough();
      for await (const chunk of output) {
        if (!response.destroyed && !response.write(chunk)) {
          try { await once(response, "drain", { signal: downstream.signal }); }
          catch (error) { if (!downstream.signal.aborted) throw error; }
        }
      }
      if (capture && !closed && call.input === undefined &&
          [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(status)) {
        requests--;
        checkpoint();
      }
      if (!response.destroyed) response.end();
      observation?.finish(ok ? "completed" : "error");
    } catch {
      observation?.finish(controller.signal.aborted ? "cancelled" : "error");
      if (!response.headersSent) policy?.release();
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else {
        response.removeHeader("content-length");
        response.writeHead(502, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Model relay could not reach its upstream" } }));
      }
    } finally {
      clearTimeout(deadline);
      response.off("close", cancel);
      active.delete(controller);
      done.resolve();
    }
  });
  // Some Windows hosts assign ephemeral ports on the Fetch blocked-port
  // list. A client using fetch cannot connect to these loopback listeners.
  for (let attempt = 0; ; attempt++) {
    const port = attempt ? randomInt(49152, 65536) : 0;
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    } catch (error) {
      if (!attempt || attempt >= 10 || error.code !== "EADDRINUSE") throw error;
      continue;
    }
    if (server.address().port > 10080) break;
    await new Promise(resolve => server.close(resolve));
  }
  async function waitForActive(timeoutMs) {
    if (!active.size || timeoutMs <= 0) return;
    let timer;
    try {
      await Promise.race([
        Promise.all(active.values()),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  return {
    endpoint: "http://127.0.0.1:" + server.address().port + "/v1",
    usage,
    snapshot,
    settle(timeoutMs = 5000) {
      settleUntil ??= performance.now() + timeoutMs;
      return waitForActive(remaining());
    },
    async finish(timeoutMs = 5000) {
      finishing = true;
      server.close();
      try { await waitForActive(Math.min(timeoutMs, remaining())); } finally { close(); }
      return snapshot();
    },
    close,
  };
  function close() {
    if (closed) return;
    closed = finishing = true;
    for (const controller of active.keys()) controller.abort();
    server.close();
    server.closeAllConnections();
  }
}
