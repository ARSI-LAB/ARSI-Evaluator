import { modelWithLimits } from "../../src/domains/harness/solvers/agent-limits.js";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { dshModelPatch } from "../../src/runtimes/dsh/model.js";
import { parseDshConfig } from "../../src/domains/harness/solvers/dsh.js";
import { parsePiConfig } from "../../src/domains/harness/solvers/pi.js";
import { parseJiuwenswarmConfig } from "../../src/domains/harness/solvers/jiuwenswarm.js";
import { parseDifyConfig } from "../../src/domains/harness/solvers/dify.js";

const model = { name: "office-model", endpoint: "https://example.invalid/v1", provider: null, api: "openai-completions" };

test("binds solver.config.maxTokens into the DSH provider patch", () => {
  const config = parseDshConfig({ resources:{path: "bundle"}, maxTokens: 131072 });
  expect(config).toEqual({ path: "bundle", maxTokens: 131072 });

  const service = { ...model, maxTokens: 128, contextWindow: 300000 };
  const patch = parse(dshModelPatch(modelWithLimits(service, config)));
  expect(patch.find((entry: { id: string }) => entry.id === "llm-pi-ai").config.providers["arsi-evaluator"].models).toEqual([
    { id: "office-model", maxTokens: 131072, contextWindow: 300000 },
  ]);
  expect(modelWithLimits(model, {})).toBe(model);
  expect(service.maxTokens).toBe(128);
});

test("accepts the jiuwenswarm home option and rejects unknown solver fields", () => {
  expect(parseJiuwenswarmConfig({ resources:{path: "bundle"}, jiuwenswarmhome: "/tmp/jw-home" })).toEqual({
    path: "bundle",
    jiuwenswarmhome: "/tmp/jw-home",
  });
  expect(() => parseJiuwenswarmConfig({ resources:{path: "bundle"}, unknownOption: 1 })).toThrow(/unknown field unknownOption/);
});

test("accepts a positive jiuwenswarm process timeout and rejects invalid deadlines", () => {
  expect(parseJiuwenswarmConfig({ resources:{path: "bundle"}, jiuwenswarmTimeoutSeconds: 1200 })).toEqual({
    path: "bundle",
    jiuwenswarmTimeoutSeconds: 1200,
  });
  for (const jiuwenswarmTimeoutSeconds of [0, -1, 1.5, "1200", null, true, Infinity]) {
    expect(() => parseJiuwenswarmConfig({ resources:{path: "bundle"}, jiuwenswarmTimeoutSeconds })).toThrow(
      /solver\.config\.jiuwenswarmTimeoutSeconds/,
    );
  }
});

test("parses Pi settings as a harness-specific execution configuration", () => {
  expect(parsePiConfig({
    resources:{path: "bundle"},
    pi: { settings: { version: 1, office: { enabled: true, readOnly: false } } },
  })).toEqual({
    path: "bundle",
    pi: { settings: { version: 1, office: { enabled: true, readOnly: false } } },
  });
  expect(() => parsePiConfig({ resources:{path: "bundle"}, pi: { profile: "evaluator-office" } })).toThrow(
    /unknown field profile/,
  );
});

test("parses Dify options under dify and rejects old solver fields", () => {
  expect(parseDifyConfig({ resources:{path: "bundle"}, dify: { baseUrl: "https://dify.example///", registryPath: "registry.json" } })).toEqual({
    path: "bundle", dify: { baseUrl: "https://dify.example", registryPath: "registry.json" },
  });
  for (const field of ["resourcePath", "baseUrl", "apiKeyEnv", "appId", "registryPath"]) {
    expect(() => parseDifyConfig({ resources:{path: "bundle"}, [field]: "old" })).toThrow(/unknown field/);
  }
  for (const dify of [null, {}, { baseUrl: "" }, { baseUrl: "https://dify.example", apiKeyEnv: "OLD" }]) {
    expect(() => parseDifyConfig({ resources:{path: "bundle"}, dify })).toThrow();
  }
});

test.each(["not-a-url", "file:///tmp/dify", "https://user:password@dify.example", "https://dify.example?token=secret",
  "https://dify.example#secret", "https://dify.example/v1", "https://dify.example/v1/workflows/run"])(
  "rejects an invalid Dify service address: %s", baseUrl => {
    expect(() => parseDifyConfig({ resources:{path: "bundle"}, dify: { baseUrl } })).toThrow(/solver.config.dify.baseUrl/);
  },
);
