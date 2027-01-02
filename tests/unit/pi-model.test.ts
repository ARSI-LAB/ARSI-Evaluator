import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { modelFor } from "../../src/runtimes/pi/runner.js";

test.each(["gpt-4.1", "private-unknown-model"])("Pi resolves %s metadata at a custom endpoint", async name => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const provider = name === "gpt-4.1" ? "openai" : null;
  const original = provider && runtime.getModel(provider, name);
  const endpoint = "https://model.invalid/v1";
  const model = await modelFor({
    schemaVersion: 1, key: { runId: "run", unitId: "task", attemptId: "first" },
    input: { id: "task", prompt: "hello" }, workdir: "/workspace", outputDir: "/output",
    model: { name, provider, endpoint, api: "openai-completions" },
    auth: { value: "fixture-model-key", reference: null },
  }, runtime);
  expect(model).toMatchObject({ id: name, baseUrl: endpoint });
  expect(JSON.stringify(model)).not.toContain("fixture-model-key");
  if (provider) {
    expect(original).toBeDefined();
    expect(model.contextWindow).toBe(original?.contextWindow);
    expect(model.maxTokens).toBe(original?.maxTokens);
  } else {
    expect(model).toMatchObject({ contextWindow: 144_384, maxTokens: 128_000 });
  }
});
