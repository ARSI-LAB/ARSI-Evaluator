import "../fixtures/network-fetch.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { runCli } from "../../src/cli/main.js";
import { loadConfig } from "../../src/application/config.js";
import { bootstrap } from "../../src/application/plugins/bootstrap.js";

test.each([60, 120, 3600])("YAML durationSeconds=%s overrides the profile without other configuration changes", async durationSeconds => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/agentx-duration-config-"));
  const file = join(root, "experiment.yaml");
  await writeFile(file, stringify({
    protocol: "infer-engine", benchmark: { name: "agentx" }, evaluation: { target: { service: { model: "fixture/model", base_url: "http://localhost:8000/v1", api_key: "${AGENTX_CONFIG_KEY}" } }, workload: { type: "time-window", durationSeconds } },
  }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
  try {
    const config = await loadConfig(file, {}, { ...process.env, AGENTX_CONFIG_KEY: "fixture-key" });
    expect(config.experiment.benchmark.config).toMatchObject({ mode: "standard", durationSeconds, seed: 42 });
    expect(config.experiment.run.timeoutSeconds).toBe(10800);
    const components = await bootstrap(config, root);
    await components.dispose();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  { workload: { type: "smoke" } },
  { workload: { type: "time-window" }, config: { mode: "smoke" } },
])("removed smoke configuration fails before source, model or hardware access: %j", async selection => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/agentx-config-"));
  const file = join(root, "removed-scenario.yaml");
  vi.stubEnv("AGENTX_CONFIG_KEY", "fixture-key");
  await writeFile(file, stringify({
    protocol: "infer-engine", benchmark: { name: "agentx", config: selection.config }, evaluation: { workload: selection.workload, target: { service: { model: "fixture/model", base_url: "http://localhost:8000/v1", api_key: "${AGENTX_CONFIG_KEY}" } } },
  }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
  try {
    for (const args of [["doctor", file], ["run", file, "--dry-run"]]) {
      const messages: string[] = [];
      const code = await runCli(args, { out: text => { messages.push(text); }, error: text => { messages.push(text); } });
      expect(code).not.toBe(0);
      expect(messages.join("\n")).toMatch(/unknown evaluation.workload.type smoke|benchmark.config.mode/iu);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
