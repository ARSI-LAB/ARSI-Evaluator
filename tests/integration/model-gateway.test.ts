import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, Type } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, expect, test } from "vitest";
import { loadConfig, loadSavedConfig } from "../../src/application/config.js";
import { inspectExperiment } from "../../src/application/inspection.js";
import { exportConfig } from "../../src/config/export.js";
import { runtimeBinding } from "../../src/core/policies/service-bindings.js";
import { parseRuntimeServices } from "../../src/infrastructure/ray/runtime-services.js";
import { completeJudge } from "../../src/infrastructure/models/judge.js";
import { parseRunnerInput, projectRunnerInput } from "../../src/runtimes/pi/protocol.js";
import { modelFor } from "../../src/runtimes/pi/runner.js";
import { nativeCodeModel } from "../fixtures/native-code-model.js";

const directory = await mkdtemp(join(tmpdir(), "arsi-gateways-"));
afterAll(() => rm(directory, { recursive: true, force: true }));
const id = "codex/gpt-6.3-astra";
const endpoint = "http://127.0.0.1:3425/v1";
const secret = "fictional-gateway-test-secret";
const experiment = {
  gateways: { shared: { type: "magpie" } },
  services: { main: { gateway: "shared", model: id }, judge: { model: "grader", base_url: "https://example.org/v1", api_key: "${JUDGE}" } },
  benchmark: { name: "simpleqa", config: { judgeService: "judge" } }, evaluation: { solver: { name: "codex", service: "main" } },
  environment: "local",
};

async function save(name: string, data: unknown) {
  const path = join(directory, name + ".yaml");
  await writeFile(path, JSON.stringify(data));
  return path;
}

test("inspect, export, saved resume and Ray wire preserve the local binding and separate judge", async () => {
  const file = await save("mixed", experiment);
  const { document, runtimeCredentials } = await inspectExperiment({ file, overrides: {}, env: {} });
  expect(runtimeCredentials).toBe(false);
  expect(document.gatewayBindings).toEqual({ main: { gateway: "shared", model: id, protocol: "openai-responses", endpoint } });
  const env = { JUDGE: secret };
  const config = await loadConfig(file, {}, env);
  expect(config.auths.main).toEqual({ value: "magpie-arsi-evaluator", reference: null });
  expect(config.auths.judge?.value).toBe(secret);
  const exported = await save("export", document.experiment);
  const saved = await save("saved", config.persisted);
  for (const path of [exported, saved]) expect(await readFile(path, "utf8")).not.toContain(secret);
  const reloaded = await loadSavedConfig(saved, env);
  for (const restored of [reloaded, await loadConfig(exported, {}, env),
    await loadConfig(await save("reexport", exportConfig(reloaded)), {}, env)]) {
    expect(restored.experiment).toEqual(config.experiment);
    expect(restored.auths).toEqual(config.auths);
  }
  const { model, auth } = runtimeBinding(config);
  expect(parseRuntimeServices({ services: { main: { model, auth } } }).main).toEqual({ model, auth });
});

test("the published playbook loads without a model API key or a running Magpie", async () => {
  const loaded = await loadConfig("playbook/gsm8k/gsm8k-magpie-codex.yaml", {}, { MAGPIE_MODEL: id });
  expect(loaded.experiment.run.maxUnits).toBe(1);
  expect(loaded.experiment.components.solver!.name).toBe("codex");
  expect(runtimeBinding(loaded).model).toMatchObject({ name: id, endpoint, api: "openai-responses" });
});

test("remote gateway requires a reference and CLI overrides affect only the selected service", async () => {
  const file = await save("remote", { ...experiment,
    gateways: { shared: { type: "magpie", url: "https://gw.example.org", api_key: "${KEY}" } },
    services: { ...experiment.services, judge: { gateway: "shared", model: "grader" } } });
  await expect(loadConfig(file, {}, {})).rejects.toThrow(/missing environment variable KEY/);
  const env = { KEY: secret, OTHER: "override-key" };
  const loaded = await loadConfig(file, { model: "changed", endpoint, apiKeyEnv: "OTHER" }, env);
  expect(runtimeBinding(loaded)).toMatchObject({ model: { name: "changed", endpoint }, auth: { value: env.OTHER } });
  expect(loaded.experiment.services.judge?.endpoint).toBe("https://gw.example.org/v1");
  expect(loaded.auths.judge?.value).toBe(secret);
  expect(loaded.resolution?.origins["services.main.endpoint"]).toBe("CLI override");
  const published = exportConfig(loaded);
  expect(JSON.stringify(published)).not.toContain(secret);
  expect(JSON.stringify(published)).not.toContain(env.OTHER);
  expect((await loadConfig(await save("overrides", published), {}, env)).auths).toEqual(loaded.auths);
  const local = await save("override-local", experiment);
  await expect(loadConfig(local, { endpoint: "https://remote.example.org/v1" }, { JUDGE: secret })).rejects.toThrow(/requires api_key/);
});

test.each([
  ["openai-completions", "/v1/chat/completions", undefined],
  ["openai-completions", "/v1/chat/completions", 4096],
  ["openai-responses", "/v1/responses", 4096],
  ["anthropic-messages", "/v1/messages", 4096],
] as const)("Pi gateway %s streams tools and usage via %s with maxTokens=%s", async (api, path, maxTokens) => {
  const fixture = await nativeCodeModel("read");
  try {
    const file = await save(api, {
      gateways: { shared: { type: "magpie", url: new URL(fixture.endpoint).origin, api_key: "${KEY}" } },
      services: { default: { gateway: "shared", model: id, api, maxTokens } },
      benchmark: "gsm8k", environment: "local",
    });
    const loaded = await loadConfig(file, {}, { KEY: secret });
    const input = parseRunnerInput(projectRunnerInput({
      ...runtimeBinding(loaded), key: { runId: "run", unitId: "read", attemptId: "first" },
      input: { id: "read", prompt: "read input" }, workdir: directory, outputDir: directory,
    }));
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    const model = await modelFor(input, runtime);
    let originalPayload: unknown;
    const result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: input.input.prompt, timestamp: 1 }],
      tools: [{ name: "read", description: "Read file", parameters: Type.Object({ path: Type.String() }) }],
    }, { apiKey: input.auth.value, maxRetries: 0, onPayload(payload) { originalPayload = payload; } });
    expect(fixture.routes).toEqual([{ pathname: path, credential: api === "anthropic-messages" ? secret : "Bearer " + secret }]);
    const [request] = fixture.requests;
    expect(request).toMatchObject({ model: id, stream: true });
    if (maxTokens === undefined) {
      // The SDK's input still carries its budget after the runner omits it on the wire.
      expect(originalPayload).toHaveProperty("max_completion_tokens", expect.any(Number));
      expect(request).not.toHaveProperty("max_tokens");
      expect(request).not.toHaveProperty("max_completion_tokens");
    } else if (api === "openai-responses") {
      expect(request?.max_output_tokens).toBe(maxTokens);
    } else {
      expect(request?.max_tokens ?? request?.max_completion_tokens).toBe(maxTokens);
    }
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read" }));
    expect(result.usage).toMatchObject({ input: 123, output: 7 });
    expect(JSON.stringify(loaded.persisted)).not.toContain(secret);
  } finally { await fixture.close(); }
}, 15000);

test("gateway authentication failure stays on the requested service and redacts the key", async () => {
  const routes: string[] = [];
  const server = createServer((request, response) => {
    routes.push(request.url ?? "");
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "unauthorized " + secret } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const host = server.address();
    if (!host || typeof host === "string") throw new Error("No gateway port");
    const file = await save("failure", {
      gateways: { shared: { type: "magpie", url: "http://127.0.0.1:" + host.port, api_key: "${KEY}" } },
      services: { default: { gateway: "shared", model: id, retry: { maxAttempts: 1 } },
        backup: { base_url: "http://127.0.0.1:" + host.port + "/backup", model: "other", api_key: "${OTHER}" } },
      benchmark: "gsm8k", environment: "local",
    });
    const binding = runtimeBinding(await loadConfig(file, {}, { KEY: secret, OTHER: "other-value" }));
    const result = completeJudge("example", binding.model, binding.auth, AbortSignal.timeout(5000));
    await expect(result).rejects.toThrow(/401|unauthorized|MODEL_AUTH_FAILED/i);
    await expect(result).rejects.not.toThrow(secret);
    expect(routes).toEqual(["/v1/chat/completions"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
