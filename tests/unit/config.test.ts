import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig, loadSavedConfig } from "../../src/application/config.js";
import { exportConfig } from "../../src/config/export.js";
import { collectCredentialReferences } from "../../src/config/credentials.js";
import { fingerprintResumeConfig } from "../../src/core/results/run-manifest.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const services = { default: { model: "fixture", base_url: "https://fixture.invalid", api_key: "${KEY}" } };
async function file(value: unknown, filename = "experiment.yaml") {
  const root = await mkdtemp(join(tmpdir(), "config-")); roots.push(root);
  const path = join(root, filename); await writeFile(path, stringify(value)); return path;
}
const load = (path: string) => loadConfig(path, {}, { KEY: "secret" });

const withEndpoint = (base_url: string) => ({ services: { default: { ...services.default, base_url } }, benchmark: "gsm8k" });
test.each([
  "https://test.invalid/v1?api_key=marker", "https://user:marker@test.invalid",
  "https://test.invalid/v1?api-version=1&%61ccess_token=marker", "https://test.invalid/v1?KEY=marker",
])("reject literal and expanded service URL credentials without echoing values, case %#", async address => {
  const path = await file(withEndpoint("${ENDPOINT}"));
  const literal = await file(withEndpoint(address));
  for (const run of [() => load(literal), () => loadConfig(path, {}, { KEY: "marker", ENDPOINT: address })]) {
    const attempt = run();
    await expect(attempt).rejects.toThrow(/credential-free URL/);
    await expect(attempt).rejects.not.toThrow(/marker/);
  }
});

test("non-credential query parameters survive inspection", async () => {
  const path = await file(withEndpoint("${ENDPOINT}"));
  const allowed = "https://test.invalid/v1?api-version=2026";
  const valid = await loadConfig(path, {}, { KEY: "marker", ENDPOINT: allowed });
  expect(valid.experiment.services.default?.endpoint).toBe(allowed);
  expect(JSON.stringify(valid.persisted)).not.toContain("marker");
});

test("credential discovery reads names without resolving their values", () => {
  expect([...collectCredentialReferences({ services, benchmark: { config: { hfToken: "${DATA}" } } })])
    .toEqual(["KEY", "DATA"]);
  expect(() => collectCredentialReferences({ hfToken: "marker" })).toThrow(/environment reference/);
  expect(() => collectCredentialReferences({ base_url: "${URL}?token=marker" })).toThrow(/credential-free URL/);
});

test("saved GSM8K config preserves its protocol and resume identity", async () => {
  const current = await load(await file({ services, benchmark: "gsm8k" }));
  expect(current.experiment.protocol ?? "harness").toBe("harness");
  const path = await file({ ...current.experiment, services: { default: { ...current.experiment.services.default, apiKey: "${KEY}" } },
    benchmark: { name: "gsm8k", config: current.experiment.benchmark.config } });
  const historical = await loadSavedConfig(path, { KEY: "secret" });
  expect(historical.experiment.benchmark).not.toHaveProperty("evaluationScenario");
  expect(fingerprintResumeConfig(current.persisted)).toBe(fingerprintResumeConfig(historical.persisted));
});

test("parsed inference experiments export a reloadable public target and retain their saved execution layout", async () => {
  const input = { protocol: "infer-engine", benchmark: { name: "aisbench" }, evaluation: { target: { service: services.default,
    load: { ssh: "load", aisbench: { version: "fixture", pythonExecutable: "/python" } } }, workload: { type: "dataset", dataset: "gsm8k_gen" } } };
  const loaded = await load(await file(input));
  const exported = exportConfig(loaded);
  expect(exported).toMatchObject(input);
  const reloaded = await load(await file(exported));
  const saved = await loadSavedConfig(await file(loaded.persisted), { KEY: "secret" });
  expect(reloaded.experiment.benchmark).toEqual(loaded.experiment.benchmark);
  expect(saved.experiment.benchmark).toEqual(loaded.experiment.benchmark);
  expect(saved.experiment.protocol).toBe("infer-engine");
});

test.each(["minimal", "low", "medium", "high", "xhigh", "max"])("service reasoning effort %s survives export, save and resume identity", async reasoningEffort => {
  const loaded = await load(await file({ services: { default: { ...services.default, reasoningEffort } }, benchmark: "gsm8k" }));
  expect(loaded.experiment.services.default?.reasoningEffort).toBe(reasoningEffort);
  expect(exportConfig(loaded)).toHaveProperty("services.default.reasoningEffort", reasoningEffort);
  const saved = await loadSavedConfig(await file(loaded.persisted, "saved.yaml"), { KEY: "secret" });
  expect(saved.experiment.services.default?.reasoningEffort).toBe(reasoningEffort);
  const defaults = await load(await file({ services, benchmark: "gsm8k", output: loaded.experiment.output }));
  expect(defaults.experiment.services.default).not.toHaveProperty("reasoningEffort");
  expect(fingerprintResumeConfig(loaded.persisted)).not.toBe(fingerprintResumeConfig(defaults.persisted));
});

test.each(["", "automatic", "MAX", 1, null, false])("rejects invalid service reasoning effort %j", async reasoningEffort => {
  await expect(load(await file({ services: { default: { ...services.default, reasoningEffort } }, benchmark: "gsm8k" })))
    .rejects.toThrow(/reasoningEffort/);
});

test("model input capabilities survive export and saved loading and change resume identity", async () => {
  const path = await file({ services: { default: { ...services.default, inputModalities: ["text", "image"] } }, benchmark: "gsm8k" });
  const loaded = await load(path);
  expect(exportConfig(loaded)).toHaveProperty("services.default.inputModalities", ["text", "image"]);
  const saved = await loadSavedConfig(await file(loaded.persisted, "saved.yaml"), { KEY: "secret" });
  expect(saved.experiment.services.default?.inputModalities).toEqual(["text", "image"]);
  expect(JSON.stringify(loaded.persisted)).not.toContain("secret");
  const text = await load(await file({ services, benchmark: "gsm8k", output: loaded.experiment.output }));
  expect(fingerprintResumeConfig(loaded.persisted)).not.toBe(fingerprintResumeConfig(text.persisted));
});

test.each([undefined, { name: "local" }, { name: "local", config: {} }])("local execution and preparation default to one with scheduler %j", async scheduler => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", ...(scheduler ? { scheduler } : {}),
    run: { preparation: {} } }));
  expect(loaded.experiment.scheduler).toEqual({ name: "local", config: { concurrency: 1 } });
  expect(loaded.experiment.run.preparation).toMatchObject({ concurrency: 1 });
  expect(loaded.persisted).toHaveProperty("scheduler.config.concurrency", 1);
});

test("explicit execution/preparation limits and saved serial configurations retain their values", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", scheduler: { concurrency: 3 },
    run: { preparation: { concurrency: 2 } } }));
  expect(loaded.experiment.scheduler.config.concurrency).toBe(3);
  expect(loaded.experiment.run.preparation?.concurrency).toBe(2);
  const serial = await load(await file({ services, benchmark: "gsm8k", scheduler: { concurrency: 1 } }));
  const saved = await loadSavedConfig(await file(serial.persisted, "saved.yaml"), { KEY: "secret" });
  expect(saved.experiment.scheduler.config.concurrency).toBe(1);
});

test.each(["solveTimeoutSeconds", "verifyTimeoutSeconds", "scoreAfterSolveTimeout", "includeTaskAnswer"])("rejects domain option run.%s", async field => {
  await expect(load(await file({ services, benchmark: "gsm8k", run: { [field]: true } }))).rejects.toThrow(field);
});

test("whole-task default is two hours and omitted phase overrides remain absent", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k" }));
  expect(loaded.experiment.run.timeoutSeconds).toBe(7200);
  expect(loaded.experiment.run).not.toHaveProperty("solveTimeoutSeconds");
  expect(loaded.experiment.run).not.toHaveProperty("verifyTimeoutSeconds");
  expect(loaded.persisted).not.toHaveProperty("protocolOptions.solveTimeoutSeconds");
  expect(loaded.persisted).not.toHaveProperty("protocolOptions.verifyTimeoutSeconds");
});

test("stored options cannot shadow a protocol component", async () => {
  const { persisted } = await load(await file({ services, benchmark: "gsm8k" }));
  const path = await file(Object.assign({}, persisted, { protocolOptions: { solver: "spoofed" } }), "saved.yaml");
  await expect(loadSavedConfig(path, { KEY: "secret" })).rejects.toThrow("Protocol option conflicts with component: solver");
});

test("whole-task and the two phase ceilings are independently configured and saved", async () => {
  const run = { timeoutSeconds: 100 };
  const evaluation = { solveTimeoutSeconds: 200, verifyTimeoutSeconds: 30 };
  const loaded = await load(await file({ services, benchmark: "gsm8k", run, evaluation }));
  expect(loaded.experiment.protocolOptions).toEqual(evaluation);
  expect(loaded.experiment.run).toMatchObject(run);
  expect(loaded.persisted).toHaveProperty("protocolOptions.solveTimeoutSeconds", 200);
  expect(loaded.persisted).toHaveProperty("protocolOptions.verifyTimeoutSeconds", 30);
});

test.each([undefined, true, false])("evaluation.scoreAfterSolveTimeout %j survives config save and reload", async scoreAfterSolveTimeout => {
  const evaluation = scoreAfterSolveTimeout === undefined ? {} : { scoreAfterSolveTimeout };
  const loaded = await load(await file({ services, benchmark: "gsm8k", evaluation }));
  const saved = await loadSavedConfig(await file(loaded.persisted, "saved.yaml"), { KEY: "secret" });
  for (const config of [loaded, saved]) {
    expect(config.experiment.protocolOptions?.scoreAfterSolveTimeout).toBe(scoreAfterSolveTimeout);
    expect(Object.hasOwn(config.experiment.protocolOptions ?? {}, "scoreAfterSolveTimeout")).toBe(scoreAfterSolveTimeout !== undefined);
  }
});

test.each([0, "false", null])("evaluation.scoreAfterSolveTimeout rejects non-boolean value %j", async value => {
  await expect(load(await file({ services, benchmark: "gsm8k", evaluation: { scoreAfterSolveTimeout: value } })))
    .rejects.toThrow("evaluation.scoreAfterSolveTimeout must be a boolean");
});

test("preparation base and optional round limit survive saving without injecting an omitted round limit", async () => {
  const preparation = { mode: "pipeline", concurrency: 32, environmentTimeoutSeconds: 600, roundTimeoutSeconds: 7200 };
  const loaded = await load(await file({ services, benchmark: "gsm8k", run: { preparation } }));
  expect(loaded.experiment.run.preparation).toEqual(preparation);
  expect(loaded.persisted).toHaveProperty("run.preparation", preparation);
  const saved = await loadSavedConfig(await file(loaded.persisted, "saved.yaml"), { KEY: "secret" });
  expect(saved.experiment.run.preparation).toEqual(preparation);
  const omitted = await load(await file({ services, benchmark: "gsm8k", run: { preparation: { concurrency: 2 } } }));
  expect(omitted.experiment.run.preparation).not.toHaveProperty("roundTimeoutSeconds");
});

test.each(["environmentTimeoutSeconds", "roundTimeoutSeconds"])("invalid preparation %s is rejected", async key => {
  for (const value of [0, -1, null, "600", Number.POSITIVE_INFINITY, 2147484])
    await expect(load(await file({ services, benchmark: "gsm8k", run: { preparation: { [key]: value } } }))).rejects.toThrow();
});

test.each(["solveTimeoutSeconds", "verifyTimeoutSeconds"])("phase ceiling %s rejects zero, negative and nonnumeric input", async field => {
  for (const value of [0, -1, "10", null, 1.5]) {
    await expect(load(await file({ services, benchmark: "gsm8k", evaluation: { [field]: value } }))).rejects.toThrow(`evaluation.${field}`);
  }
});

test.each([
  ["gsm8k", "gsm8k-dsh.yaml", "gsm8k", "gsm8k-dsh"],
  ["deepswe", "experiment.v2.yml", "deepswe", "experiment.v2"],
  [{ name: "workbuddy", scenario: "office" }, "Office 评测.YAML", "workbuddy", "Office 评测"],
] as const)("default output groups %j and %s beneath the repository results directory", async (benchmark, filename, name, stem) => {
  const path = await file({ services, benchmark }, filename);
  const loaded = await load(path);
  const expected = join(import.meta.dirname, "../..", "results", name, stem);
  expect(loaded.experiment.output.directory).toBe(expected);
  expect(loaded.persisted).toHaveProperty("output.directory", expected);
  expect(loaded.resolution?.origins["output.directory"]).toBe("generated");
});

test("empty output uses the filename default, and exported or saved configs retain that directory", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", output: {} }, "original.yml"));
  const expected = join(import.meta.dirname, "../..", "results", "gsm8k", "original");
  expect(loaded.experiment.output.directory).toBe(expected);
  const exported = await load(await file(exportConfig(loaded), "renamed-export.yaml"));
  expect(exported.experiment.output.directory).toBe(expected);
  const saved = await loadSavedConfig(await file(loaded.persisted, "saved-config.yaml"), { KEY: "secret" });
  expect(saved.experiment.output.directory).toBe(expected);
});

test.each([
  [{ mode: "pipeline", concurrency: 4, lookahead: 10 }, true],
  [{ mode: "pipeline", concurrency: 4, lookahead: 3 }, false],
  [{ mode: "pipeline", concurrency: 0 }, false],
  [{ mode: "pipeline", lookahead: -1 }, false],
  [{ mode: "batch", concurrency: 2 }, true],
  [{ mode: "batch", concurrency: 0 }, false],
  [{ mode: "batch", concurrency: 1.5 }, false],
  [{ mode: "batch", concurrency: "2" }, false],
  [{ mode: "batch", lookahead: 10 }, false],
  [{ mode: "unknown" }, false],
  [{ mode: "pipeline", typo: 2 }, false],
])("validates preparation %j", async (preparation, valid) => {
  const path = await file({ services, benchmark: "gsm8k", run: { preparation } });
  if (!valid) await expect(load(path)).rejects.toThrow(/run.preparation/);
  else expect((await load(path)).experiment.run.preparation).toEqual(preparation);
});

test.each([{}, { mode: "batch" }, { mode: "pipeline" }, { concurrency: 2 }, { lookahead: 4 }])("defaults local preparation fields for %j", async preparation => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", scheduler: { concurrency: 4 }, run: { preparation } }));
  expect(loaded.experiment.run.preparation).toEqual({ mode: "pipeline", concurrency: 4, ...preparation });
  expect(loaded.persisted).toHaveProperty("run.preparation", { mode: "pipeline", concurrency: 4, ...preparation });
});

test("lookahead is validated against execution concurrency when preparation concurrency is omitted", async () => {
  await expect(load(await file({ services, benchmark: "gsm8k", scheduler: { concurrency: 4 },
    run: { preparation: { lookahead: 3 } } }))).rejects.toThrow(/run.preparation.lookahead/);
  const loaded = await load(await file({ services, benchmark: "gsm8k", scheduler: { concurrency: 4 },
    run: { preparation: { concurrency: 2, lookahead: 3 } } }));
  expect(loaded.experiment.run.preparation).toEqual({ mode: "pipeline", concurrency: 2, lookahead: 3 });
});

test("Ray partial preparation retains batch mode and inherits execution concurrency", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", scheduler: { name: "ray", concurrency: 4 }, run: { preparation: {} } }));
  expect(loaded.experiment.run.preparation).toEqual({ mode: "batch", concurrency: 4 });
  await expect(load(await file({ services, benchmark: "gsm8k", scheduler: { name: "ray", concurrency: 4 },
    run: { preparation: { lookahead: 4 } } }))).rejects.toThrow(/run.preparation.lookahead/);
});

test("omitted preparation keeps the historical configuration fingerprint inputs unchanged", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k" }));
  expect(loaded.experiment.run.preparation).toBeUndefined();
  expect(loaded.persisted).not.toHaveProperty("run.preparation");
});

test("rejects removed whole-task retry configuration", async () => {
  await expect(load(await file({ services, benchmark: "gsm8k", run: { taskRetry: { maxAttempts: 1 } } })))
    .rejects.toThrow(/taskRetry/);
});

test.each([{ benchmarks: [] }, { model: {} }, { solver: {} }])("rejects legacy root fields %j", async legacy => {
  await expect(load(await file({ services, benchmark: "gsm8k", ...legacy }))).rejects.toThrow(/unknown field/);
});

test("exports current YAML and explicitly reads saved execution configuration", async () => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", environment: "local" }));
  expect((await load(await file(exportConfig(loaded)))).experiment).toEqual(loaded.experiment);
  const saved = await file(loaded.persisted);
  await expect(load(saved)).rejects.toThrow(/unknown field/);
  expect((await loadSavedConfig(saved, { KEY: "secret" })).experiment).toEqual(loaded.experiment);
});

test("sensitive plugin references survive nested config persistence but expanded values do not", async () => {
  const path = await file({ services, protocol: "harness", benchmark: { name: "unregistered", config: {
    accessToken: "${DATA_TOKEN}", nested: [{ secret: "${NESTED_SECRET}" }], literalSecret: "literal-sensitive-value",
  } } });
  const loaded = await loadConfig(path, {}, { KEY: "model-secret", DATA_TOKEN: "dataset-secret", NESTED_SECRET: "nested-value" }, { validatePlugins: false });
  expect(loaded.persisted).toMatchObject({ benchmark: { config: { accessToken: "${DATA_TOKEN}", nested: [{ secret: "${NESTED_SECRET}" }], literalSecret: "[redacted]" } } });
  for (const secret of ["dataset-secret", "nested-value", "literal-sensitive-value"]) expect(JSON.stringify(loaded.persisted)).not.toContain(secret);
});


test("resolves only referenced credentials and preserves unused references", async () => {
  const loaded = await load(await file({ services: { ...services,
    unused: { model: "other", base_url: "https://unused.invalid", api_key: "${UNSET_KEY}" } }, benchmark: "gsm8k" }));
  expect(loaded.auths.default).toEqual({ value: "secret", reference: "KEY" });
  expect(loaded.auths.unused).toBeUndefined();
  expect(JSON.stringify(loaded.persisted)).toContain("${UNSET_KEY}");
});

test("requires explicit routes with multiple non-default services", async () => {
  await expect(load(await file({ services: { a: services.default, b: services.default }, benchmark: "gsm8k" })))
    .rejects.toThrow(/No default service/);
  await expect(load(await file({ services, benchmark: { name: "gsm8k" }, evaluation: { solver: { service: "missing" } } })))
    .rejects.toThrow(/unknown service missing/);
});

test("expands judgeService before selecting its required credential", async () => {
  const path = await file({ services: { ...services, grader: { ...services.default, api_key: "${JUDGE_KEY}" } },
    benchmark: { name: "healthbench", config: { judgeService: "${JUDGE_ROUTE}" } } });
  const loaded = await loadConfig(path, {}, { KEY: "solver-secret", JUDGE_KEY: "grader-secret", JUDGE_ROUTE: "grader" });
  expect(loaded.experiment.benchmark.config.judgeService).toBe("grader");
  expect(loaded.auths.grader?.value).toBe("grader-secret");
  expect(JSON.stringify(loaded.persisted)).not.toContain("grader-secret");
  await expect(loadConfig(path, {}, { KEY: "solver-secret", JUDGE_ROUTE: "grader" })).rejects.toThrow(/JUDGE_KEY/);
});

test("rejects inline YAML credentials and CLI authentication conflicts", async () => {
  for (const api_key of [123456, false, null, "fixture-secret"]) {
    const input = await file({ services: { default: { ...services.default, api_key } }, benchmark: "gsm8k",
      evaluation: { solver: {name:"pi",config:{resources:{path:"./does-not-exist"}}} } });
    await expect(load(input)).rejects.toThrow(/api_key must reference/);
  }
  await expect(load(await file({ services: { default: { ...services.default, api_key: "plaintext" } }, benchmark: "gsm8k" })))
    .rejects.toThrow(/api_key must reference/);
  const path = await file({ services, benchmark: "gsm8k" });
  await expect(loadConfig(path, { apiKey: "inline-test-secret", apiKeyEnv: "OTHER" }, {})).rejects.toThrow(/cannot be used together/);
  const loaded = await loadConfig(path, { apiKey: "inline-test-secret" }, {});
  expect(JSON.stringify(loaded.persisted)).not.toContain('"inline-test-secret"');
  expect(loaded.auths.default?.value).toBe("inline-test-secret");
  const exported = await file(exportConfig(loaded));
  expect((await loadConfig(exported, {}, { EVALUATOR_API_KEY: "replacement" })).auths.default?.value).toBe("replacement");
});

test.each([0, -1, 1.5, null, "32768"])("rejects invalid model token budget %j", async maxTokens => {
  await expect(load(await file({ services: { default: { ...services.default, maxTokens } }, benchmark: "gsm8k" })))
    .rejects.toThrow(/maxTokens.*positive integer/);
});

test.each([0, -1, 1.5, "4"])("rejects invalid model retries %j", async maxAttempts => {
  await expect(load(await file({ services: { default: { ...services.default, retry: { maxAttempts } } }, benchmark: "gsm8k" })))
    .rejects.toThrow(/retry.maxAttempts.*positive integer/);
});

test.each([undefined, false, true])("includeTaskAnswer: %j", async includeTaskAnswer => {
  const loaded = await load(await file({ services, benchmark: "gsm8k", evaluation: { includeTaskAnswer } }));
  expect(loaded.experiment.protocolOptions?.includeTaskAnswer).toBe(includeTaskAnswer === true ? true : undefined);
});
