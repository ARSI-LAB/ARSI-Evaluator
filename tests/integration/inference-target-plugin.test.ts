import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { openPluginRegistry } from "../../src/application/plugins/open-registry.js";
import { parseUserConfig, resolveConfig } from "../../src/config/public-experiment.js";

test("an external driver owns target expansion for its workload and profile alias", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inference-target-plugin-"));
  const file = join(dir, "experiment.yaml"), patch = join(dir, "patch.yaml");
  try {
    await writeFile(join(dir, "foo.mjs"), `
export const inject = ["evaluator"];
export function apply(ctx) {
  const validate = value => value, unused = () => { throw Error("unexpected factory"); };
  const driver = { id: "inference.workload-driver@1", accepts: v => typeof v.runWorkload === "function" };
  ctx.evaluator.registerComponent(driver, "foo", validate, unused, undefined, { binding: {
    loadKey: "foo", bind({ settings, load }) {
      if (Object.keys(settings).some(k => k !== "workers")) throw Error("unknown target.load.foo field");
      return { driverConfig: { workers: settings.workers ?? 1, node: load.ssh } };
    }
  } });
  ctx.evaluator.registerComponent(driver, "other", validate, unused);
  ctx.evaluator.register("benchmark", "foo-bench", validate, unused);
  ctx.evaluator.registerProfile({ role: "driver", id: "foo-alias", plugin: { name: "foo" } });
  ctx.evaluator.registerProfile({ role: "benchmark", id: "foo-bench", protocol: "infer-engine",
    defaults: { components: { driver: "other" } },
    scenarios: { custom: { defaults: { components: { driver: "foo-alias" } } }, normal: {} },
    evaluation: { workloads: { custom: { scenario: "custom" }, normal: { scenario: "normal" } } }
  });
}`);
    await writeFile(patch, stringify([{ insert: [{ id: "third-party", name: "./foo.mjs" }] }]));
    const registry = await openPluginRegistry(patch);
    try {
      const target = { service: { model: "model", base_url: "http://localhost/v1" },
        load: { ssh: "load-host", foo: { workers: 7 }, aisbench: { version: "unused" } } };
      const source = { protocol: "infer-engine", benchmark: "foo-bench", evaluation: { workload: { type: "custom" } } };
      await writeFile(join(dir, "targets.yaml"), stringify({ targets: { shared: target } }));
      async function load(targetSelection: unknown, type = "custom") {
        await writeFile(file, stringify({ ...source, evaluation: { target: targetSelection, workload: { type } } }));
        return (await loadConfig(file, {}, {}, { registry, allowMissingAuth: true })).experiment;
      }
      const named = await load("shared");
      expect(named.components.driver).toMatchObject({ name: "foo", config: { workers: 7, node: "load-host" } });
      expect((await load(target)).components.driver).toEqual(named.components.driver);
      const independent = await load({ ...target, service: { ...target.service, engine: "sglang" } });
      expect(independent.benchmark.config).not.toHaveProperty("engineMetrics");
      expect(resolveConfig(file, parseUserConfig({ ...source, evaluation: { ...source.evaluation, target } }), registry.ctx.evaluator.configCatalog()).components.driver).toEqual(named.components.driver);
      expect((await load({ ...target, load: { ssh: "local" } })).components.driver?.config).toMatchObject({ workers: 1 });
      await expect(load({ ...target, load: { foo: { typo: 1 } } })).rejects.toThrow("target.load.foo");
      await expect(load({ ...target, load: { foos: {} } })).rejects.toThrow(/target.load.*foos/);
      await expect(load(target, "normal")).rejects.toThrow(/target adapter.*other/);
      expect((await load({ service: target.service }, "normal")).components.driver?.name).toBe("other");
    } finally { await registry.dispose(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
