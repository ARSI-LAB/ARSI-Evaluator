import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";
import { loadConfig } from "../../src/application/config.js";
import { inspectExperiment } from "../../src/application/inspection.js";
import { bootstrap } from "../../src/application/plugins/bootstrap.js";
import { runtimeBinding } from "../../src/core/policies/service-bindings.js";
import { RayScheduler } from "../../src/plugins/schedulers/ray/scheduler.js";
import { inspectResources } from "../../src/domains/harness/solvers/capabilities.js";
import { parseDeepagentsConfig } from "../../src/domains/harness/solvers/deepagents.js";
import { DshSolver, parseDshConfig } from "../../src/domains/harness/solvers/dsh.js";
import { parsePiConfig } from "../../src/domains/harness/solvers/pi.js";

const playbook = (file: string) => resolve("playbook", file.startsWith("deepswe") ? "deepswe" : "workbuddy", file);

const environment = {
  JUDGE_MODEL_NAME: "judge",
  JUDGE_MODEL_ENDPOINT: "https://judge.invalid/v1",
  JUDGE_MODEL_API_KEY: "judge-secret",
  MODEL_NAME: "controlled-model",
  MODEL_ENDPOINT: "https://example.invalid/v1",
  MODEL_API_KEY: "controlled-secret",
  EVALUATOR_JOBS_TOKEN: "controlled-jobs-token",
};

test.each([
  ["deepswe-simpleagent.yaml", "local", "simpleagent"],
  ["deepswe-ray.yaml", "ray", "simpleagent"],
  ["deepswe-dsh-ray.yaml", "ray", "dsh"],
] as const)("DeepSWE playbook %s selects Harbor with the %s scheduler and %s solver", async (file, scheduler, solver) => {
  const loaded = await loadConfig(playbook(file), {}, environment);
  expect(loaded.experiment).toMatchObject({
    benchmark: { name: "harbor", config: { dataset: "deepswe@1.1", source: { kind: "github" }, scoring: { errorValues: [-1] } } },
    environment: { name: "docker" },
    components: { solver: { name: solver } },
    scheduler: { name: scheduler },
  });
  if (scheduler === "ray") {
    expect(loaded.experiment.scheduler.config).toEqual({ concurrency: 2 });
    expect(loaded.deployment).toMatchObject({ kind: "ray-jobs", managedLocal: true });
  }
  expect(loaded.experiment.run).toMatchObject({ unitIds: null, maxUnits: null });
  expect(loaded.experiment.run?.timeoutSeconds).toBe(18000);
  expect(JSON.stringify(loaded.persisted)).not.toContain("controlled-secret");
});

test("DeepSWE playbooks keep the original model endpoint while isolated containers see a mapped one", async () => {
  const loaded = await loadConfig(resolve("playbook/deepswe/deepswe-simpleagent.yaml"), {}, environment);
  expect(runtimeBinding(loaded).model).toMatchObject({ endpoint: "https://example.invalid/v1" });
});

test("explicit Ray Client configuration still selects the Ray Client scheduler", async () => {
  const loaded = await loadConfig(resolve("playbook/deepswe/deepswe-ray.yaml"), {}, environment);
  loaded.experiment.scheduler.config = {
    endpoint: "local",
    concurrency: 1,
    collector: { certFile: "cert.pem", keyFile: "key.pem" },
  };
  const components = await bootstrap(loaded, dirname(playbook("deepswe-ray.yaml")), undefined, undefined, undefined, { prepareRuntime: false });
  try {
    expect(components.scheduler).toBeInstanceOf(RayScheduler);
  } finally {
    await components.dispose();
  }
});

test("DeepSWE Ray playbook selects the default managed DSH release", async () => {
  const { document } = await inspectExperiment({
    file: playbook("deepswe-dsh-ray.yaml"), overrides: {}, env: environment,
  });
  expect(document.solverRuntime).toMatchObject({
    solver: "dsh", source: "default", kind: "managed", version: "latest", status: "recognized",
  });
});

test("DeepSWE uses default DSH without an additional resource digest", async () => {
  const loaded = await loadConfig(playbook("deepswe-dsh-ray.yaml"), {}, environment);
  const { path } = parseDshConfig(loaded.experiment.components.solver?.config);
  const { model, auth } = runtimeBinding(loaded);
  const solver = new DshSolver(path, model, auth, {
    installation: async () => ({ id: "fixture-dsh", files: [], commands: [], probes: [] }),
  });
  const provenance = await solver.provenance(AbortSignal.timeout(15_000));
  expect(provenance.harness).toBe("dsh");
  expect(provenance.solverResourceContent).toBeUndefined();
});

test.each([
  ["deepswe/deepswe-dsh-ray.yaml", "dsh"],
  ["workbuddy/workbuddy-code-dsh-ray.yaml", "dsh"],
  ["workbuddy/workbuddy-office-dsh-ray.yaml", "dsh"],
  ["workbuddy/workbuddy-sec-dsh-ray.yaml", "dsh"],
  ["workbuddy/workbuddy-web-dsh-ray.yaml", "dsh"],
  ["gsm8k/gsm8k-dsh.yaml", "dsh"],
  ["swebench/swebench-dsh.yaml", "dsh"],
  ["swebench-pro/dsh.yaml", "dsh"],
  ["terminalbench/terminalbench-dsh.yaml", "dsh"],
  ["gsm8k/gsm8k-deepagents.yaml", "deepagents"],
  ["gsm8k/gsm8k-deepagents-docker.yaml", "deepagents"],
  ["gsm8k/gsm8k-pi-ray.yaml", "pi"],
  ["workbuddy/workbuddy-office-pi-ray.yaml", "pi"],
  ["workbuddy/workbuddy-office-pi.yaml", "pi"],
] as const)("%s uses %s without additional resources", async (file, name) => {
  const loaded = await loadConfig(resolve("playbook", file), {}, environment);
  const solver = loaded.experiment.components.solver;
  expect(solver?.name).toBe(name);
  const parse = { pi: parsePiConfig, dsh: parseDshConfig, deepagents: parseDeepagentsConfig }[name];
  expect(parse(solver?.config)).toEqual({});
  if (name === "pi") {
    expect(loaded.experiment.scheduler.name).toBe(file.endsWith("-ray.yaml") ? "ray" : "local");
  }
});

test.each(["workbuddy-web-simpleagent.yaml", "workbuddy-web-ray.yaml", "workbuddy-web-dsh-ray.yaml"])("%s binds an independent judge service and redacts both credentials", async file => {
  const loaded = await loadConfig(playbook(file), {}, environment);
  expect(loaded.experiment.benchmark.name).toBe("harbor");
  expect(loaded.experiment.components.verifier).toMatchObject({ name: "harbor-python", service: "judge" });
  expect(loaded.experiment.services.judge).toMatchObject({ name: "judge", endpoint: "https://judge.invalid/v1" });
  expect(loaded.auths.judge?.value).toBe("judge-secret");
  expect(JSON.stringify(loaded.persisted)).not.toContain("judge-secret");
  expect(JSON.stringify(loaded.persisted)).not.toContain("controlled-secret");
  const missing = { ...environment, JUDGE_MODEL_API_KEY: undefined };
  await expect(loadConfig(playbook(file), {}, missing)).rejects.toThrow(/JUDGE_MODEL_API_KEY/);
});

test.each([
  "workbuddy-office-ray.yaml", "workbuddy-office-dsh-ray.yaml",
  "workbuddy-office-pi.yaml", "workbuddy-office-pi-ray.yaml",
  "workbuddy-office-dify.yaml", "workbuddy-code-simpleagent.yaml",
  "workbuddy-code-ray.yaml", "workbuddy-code-dsh-ray.yaml",
  "workbuddy-sec-simpleagent.yaml", "workbuddy-sec-ray.yaml", "workbuddy-sec-dsh-ray.yaml",
])("%s preserves upstream programmatic grading without judge credentials", async file => {
  const loaded = await loadConfig(playbook(file), {}, {
    ...environment, JUDGE_MODEL_NAME: undefined, JUDGE_MODEL_ENDPOINT: undefined, JUDGE_MODEL_API_KEY: undefined,
    DIFY_BASE_URL: "https://dify.invalid",
    DIFY_RESOURCES: resolve(".scratch/dify-bundle"), DIFY_REGISTRY_PATH: resolve(".scratch/dify-registry.json"),
  });
  expect(loaded.experiment.components.verifier?.service).toBeUndefined();
  expect(loaded.experiment.services.judge).toBeUndefined();
  if (!file.includes("-sec-")) {
    expect(loaded.experiment.components.verifier).toMatchObject({ name: "harbor-python", config: { requireService: false } });
  }
});

test("only the explicit Pi Skill example resolves check-units on the Ray submitter", async () => {
  const loaded = await loadConfig(resolve("playbook/gsm8k/gsm8k-pi-with-skill-ray.yaml"), {}, environment);
  expect(loaded.experiment.scheduler.name).toBe("ray");
  expect(loaded.deployment?.managedLocal).toBe(true);
  const { path } = parsePiConfig(loaded.experiment.components.solver?.config);
  if (!path) throw new Error("Missing Pi skill directory");
  expect((await inspectResources(path, "pi")).hasSkills).toBe(true);
  await expect(readFile(join(path, "skills/check-units/SKILL.md"), "utf8")).resolves.toBe(
    await readFile("playbook/resources/arithmetic/skills/check-units/SKILL.md", "utf8"),
  );
});
