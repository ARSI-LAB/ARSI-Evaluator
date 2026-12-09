import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../../src/application/config.js";
import { openPluginRegistry } from "../../src/application/plugins/open-registry.js";
import { parseUserConfig, resolveConfig } from "../../src/config/public-experiment.js";

test("an external solver owns target expansion for its workload and profile alias", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inference-target-plugin-"));
  const file = join(dir, "experiment.yaml"), patch = join(dir, "patch.yaml");
  try {
    await writeFile(join(dir, "foo.mjs"), `
export const inject = ["evaluator"];
export function apply(ctx) {
  const validate = value => value, unused = () => { throw Error("unexpected factory"); };
  ctx.evaluator.register("solver", "foo", validate, unused, undefined, { inferenceTarget: {
    loadKey: "foo", bind({ settings, load }) {
      if (Object.keys(settings).some(k => k !== "workers")) throw Error("unknown target.load.foo field");
      return { solverConfig: { workers: settings.workers ?? 1, node: load.ssh } };
    }
  } });
  ctx.evaluator.register("solver", "other", validate, unused);
  ctx.evaluator.register("benchmark", "foo-bench", validate, unused);
  ctx.evaluator.registerProfile({ role: "solver", id: "foo-alias", plugin: { name: "foo" } });
  ctx.evaluator.registerProfile({ role: "benchmark", id: "foo-bench", mode: "infer-engine",
    defaults: { benchmark: { solver: "other" } },
    scenarios: { custom: { defaults: { benchmark: { solver: "foo-alias" } } }, normal: {} },
    workloads: { custom: { scenario: "custom" }, normal: { scenario: "normal" } }
  });
}`);
    await writeFile(patch, stringify([{ insert: [{ id: "third-party", name: "./foo.mjs" }] }]));
    const registry = await openPluginRegistry(patch);
    try {
      const target = { service: { model: "model", base_url: "http://localhost/v1" },
        load: { ssh: "load-host", foo: { workers: 7 }, aisbench: { version: "unused" } } };
      const source = { mode: "infer-engine", benchmark: { name: "foo-bench", workload: { type: "custom" } } };
      await writeFile(join(dir, "targets.yaml"), stringify({ targets: { shared: target } }));
      async function load(targetSelection: unknown, type = "custom") {
        await writeFile(file, stringify({ ...source, target: targetSelection, benchmark: { name: "foo-bench", workload: { type } } }));
        return (await loadConfig(file, {}, {}, { registry, allowMissingAuth: true })).experiment;
      }
      const named = await load("shared");
      expect(named.solver).toMatchObject({ name: "foo", config: { workers: 7, node: "load-host" } });
      expect((await load(target)).solver).toEqual(named.solver);
      const independent = await load({ ...target, service: { ...target.service, engine: "sglang" } });
      expect(independent.benchmark.config).not.toHaveProperty("engineMetrics");
      expect(resolveConfig(file, parseUserConfig({ ...source, target }), registry.ctx.evaluator.profiles()).solver).toEqual(named.solver);
      expect((await load({ ...target, load: { ssh: "local" } })).solver.config).toMatchObject({ workers: 1 });
      await expect(load({ ...target, load: { foo: { typo: 1 } } })).rejects.toThrow("target.load.foo");
      await expect(load({ ...target, load: { foos: {} } })).rejects.toThrow(/target.load.*foos/);
      await expect(load(target, "normal")).rejects.toThrow(/target adapter.*other/);
      expect((await load({ service: target.service }, "normal")).solver.name).toBe("other");
    } finally { await registry.dispose(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
