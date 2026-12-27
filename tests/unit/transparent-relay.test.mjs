import { createServer, request } from "node:http";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { startModelRelay } from "../../src/runtimes/shared/assets/model-relay.mjs";

async function fixture(handler, run, options = {}) {
  const upstream = createServer(handler);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const relay = await startModelRelay({ api: "openai-completions",
    baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1",
    apiKey: "provider", token: "local", captureUsage: true, ...options });
  try { await run(relay); } finally {
    relay.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}

const headers = { authorization: "Bearer local", "content-type": "application/json", "x-model-option": "native" };
const body = Buffer.from(' { "model": "fixture", "stream":true, "stream_options":{"include_usage":false},\n' +
  '"messages":[{"role":"system","content":"测试"}], "temperature":0.70, "reasoning_effort":"high", ' +
  '"max_tokens":1000, "tools":[{"name":"read"}] }\n');
const usage = { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 40,
  prompt_tokens_details: { cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 0 } };

test("the relay forwards native bytes before a complete SSE event and observes cache details independently", async () => {
  const first = Buffer.from(": comment\r\ndata: {\"text\":\"测试");
  const last = Buffer.from('\"}\r\n\r\ndata: invalid\n\ndata: ' + JSON.stringify({ id: "observed", usage }) + '\n\ndata: [DONE]\n\n');
  const release = Promise.withResolvers();
  const received = [];
  try {
    await fixture(async (req, res) => {
      received.push([req.url, req.headers.authorization, req.headers["x-model-option"], await buffer(req)]);
      res.writeHead(200, { "content-type": "text/event-stream", "x-provider-id": "original" });
      res.write(first);
      await release.promise;
      res.end(last);
    }, async relay => {
      const response = await fetch(relay.endpoint + "/chat/completions?native=1", { method: "POST", headers, body });
      expect(response.headers.get("x-provider-id")).toBe("original");
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      while (length < first.length) {
        const { value } = await reader.read();
        chunks.push(value);
        length += value.length;
      }
      expect(Buffer.concat(chunks)).toEqual(first);
      release.resolve();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      expect(Buffer.concat(chunks)).toEqual(Buffer.concat([first, last]));
      expect(received).toEqual([["/v1/chat/completions?native=1", "Bearer provider", "native", body]]);
      const counts = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 40,
        cacheWriteTokens: 10, reasoningTokens: 0 };
      expect(await relay.finish()).toEqual({ requests: 1, reported: 1, usage: { ...counts, modelUsage: { fixture: counts } } });
    }, { outputDir: fileURLToPath(import.meta.url), onMessageUsage() { throw Error("offline observer"); } });
  } finally { release.resolve(); }
});

test("compressed Responses bodies retain their original bytes and cache write counts", async () => {
  const payload = gzipSync(JSON.stringify({ usage: { input_tokens: 32, output_tokens: 4,
    input_tokens_details: { cached_tokens: 7, cache_write_tokens: 3 } } }));
  await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(payload);
  }, async relay => {
    const req = request(relay.endpoint + "/responses", { method: "POST", headers });
    const response = once(req, "response");
    req.end(body);
    const [res] = await response;
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(await buffer(res)).toEqual(payload);
    expect((await relay.finish()).usage).toMatchObject({ cacheReadTokens: 7, cacheWriteTokens: 3, totalTokens: 36 });
  }, { api: "openai-responses" });
});

test("an unreadable response is still forwarded unchanged, without a retry", async () => {
  let calls = 0;
  const payload = Buffer.from([0xff, 0, 0x61]);
  await fixture((_req, res) => {
    calls++;
    res.writeHead(200, { "content-type": "application/json" }).end(payload);
  }, async relay => {
    const res = await fetch(relay.endpoint + "/chat/completions", { method: "POST", headers, body });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(payload);
    expect((await relay.finish()).reported).toBe(0);
    expect(calls).toBe(1);
  });
});

test("ACP shutdown collects an already dispatched suggestion request exactly once after its client exits", async () => {
  const received = Promise.withResolvers();
  let calls = 0;
  await fixture(async (req, res) => {
    calls++;
    await buffer(req);
    received.resolve(res);
  }, async relay => {
    // ACP end_turn can arrive before the suggestion request reaches the relay.
    await relay.settle();
    const req = request(relay.endpoint + "/chat/completions", { method: "POST", headers });
    req.on("error", () => {});
    req.end(body);
    const res = await received.promise;
    req.destroy();
    await once(req, "close").catch(() => {});
    const final = relay.finish();
    const event = "data: " + JSON.stringify({ usage }) + "\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" }).end(event + event + "data: [DONE]\n\n");
    expect(await final).toMatchObject({ requests: 1, reported: 1, usage: { totalTokens: 120 } });
    expect(calls).toBe(1);
  });
});

test.each(["deadline", "stop"])("an abandoned ACP stream is bounded by %s", async end => {
  const closed = Promise.withResolvers();
  await fixture((_req, res) => {
    res.on("close", () => closed.resolve());
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: {}\n\n");
  }, async relay => {
    const response = await fetch(relay.endpoint + "/chat/completions", { method: "POST", headers, body });
    const settled = relay.settle();
    await response.body.cancel();
    if (end === "stop") relay.close();
    const final = await relay.finish(25);
    await Promise.all([closed.promise, settled]);
    expect(final).toEqual({ requests: 1, reported: 0, usage: {} });
  });
});

test("waiting for the ACP session and the CLI process shares one shutdown deadline", async () => {
  const closed = Promise.withResolvers();
  await fixture((_req, res) => {
    res.once("close", () => closed.resolve());
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: {}\n\n");
  }, async relay => {
    const response = await fetch(relay.endpoint + "/chat/completions", { method: "POST", headers, body });
    await relay.settle(0);
    const final = await relay.finish(60_000);
    await response.body.cancel().catch(() => {});
    await closed.promise;
    expect(final).toEqual({ requests: 1, reported: 0, usage: {} });
  });
});

test("the provider sees client cancellation before a usage frame", async () => {
  const cancelled = Promise.withResolvers();
  await fixture((_req, res) => {
    res.on("close", () => cancelled.resolve());
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: {}\n\n");
  }, async relay => {
    const response = await fetch(relay.endpoint + "/chat/completions", { method: "POST", headers, body });
    await response.body.cancel();
    await cancelled.promise;
    expect(await relay.finish()).toEqual({ requests: 1, reported: 0, usage: {} });
  });
});

test("a detached non-stream suggestion can report usage after the normal five-second shutdown window", async () => {
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  await fixture(async (req, res) => {
    requests++;
    expect(JSON.parse((await buffer(req)).toString())).toEqual({ model: "fixture", stream: false });
    sent.resolve();
    await release.promise;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 3 } }));
  }, async relay => {
    const client = request(relay.endpoint + "/chat/completions", { method: "POST", headers });
    client.on("error", () => {});
    client.end(JSON.stringify({ model: "fixture", stream: false }));
    await sent.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      client.destroy();
      await once(client, "close").catch(() => {});
      const result = relay.finish();
      await vi.advanceTimersByTimeAsync(8000);
      release.resolve();
      expect(await result).toMatchObject({ requests: 1, reported: 1, usage: { totalTokens: 13 } });
      expect(requests).toBe(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  }, { drainNonstreamMs: 30_000 });
});

test.each(["deadline", "cancel"])("a pending non-stream suggestion stays incomplete on %s", async mode => {
  const sent = Promise.withResolvers();
  const closed = Promise.withResolvers();
  await fixture((_req, res) => {
    res.on("close", closed.resolve);
    sent.resolve();
  }, async relay => {
    const client = request(relay.endpoint + "/chat/completions", { method: "POST", headers });
    client.on("error", () => {});
    client.end(JSON.stringify({ model: "fixture", stream: false }));
    await sent.promise;
    client.destroy();
    if (mode === "cancel") relay.close();
    expect(await relay.finish()).toEqual({ requests: 1, reported: 0, usage: {} });
    await closed.promise;
  }, { drainNonstreamMs: mode === "cancel" ? 30_000 : 40 });
});

test.each([
  ["openai-completions", "/chat/completions", { total_tokens: 50, completion_tokens: 12 }],
  ["openai-responses", "/responses", { total_tokens: 50, input_tokens: 38 }],
])("recovers one exact %s count without retrying or filling unknown fields", async (api, path, partial) => {
  const events = [{ usage: partial }, { usage: { total_tokens: 40 } }, {},
    { usage: { total_tokens: 1, input_tokens: 2 } }];
  let calls = 0;
  await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(events[calls++]));
  }, async relay => {
    for (const event of events) {
      const response = await fetch(relay.endpoint + path, { method: "POST", headers, body: "{}" });
      expect(await response.text()).toBe(JSON.stringify(event));
    }
    expect(await relay.finish()).toEqual({ requests: 4, reported: 1,
      usage: { inputTokens: 38, outputTokens: 12, totalTokens: 50 } });
    expect(calls).toBe(4);
  }, { api });
});

test("a total and an Anthropic output do not define its cache-exclusive input", async () => {
  await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      usage: { total_tokens: 15, output_tokens: 4, cache_read_input_tokens: 3 },
    }));
  }, async relay => {
    const response = await fetch(relay.endpoint + "/messages", { method: "POST", headers, body: "{}" });
    await response.text();
    expect(await relay.finish()).toEqual({ requests: 1, reported: 0, usage: {} });
  }, { api: "anthropic-messages" });
});
