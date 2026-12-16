import { solverContract, verifierContract } from "../../src/domains/harness/contracts.js";
import { dirname, resolve } from "node:path";
import { expect, test } from "vitest";
import { diagnose } from "../../src/application/diagnostics/doctor.js";
import { openPluginRegistry } from "../../src/application/plugins/open-registry.js";
import type { LoadedConfig } from "../../src/config/loaded.js";
import type { DoctorContext } from "../../src/core/contracts/experiment-commands.js";
import type { PluginRole } from "../../src/core/contracts/plugin.js";
import { expectRecord } from "../../src/core/validation/input.js";

test.each([true, false])("doctor scopes service credentials to the selected role (bound=%s)", async bound => {
  const file = resolve("experiment.yaml");
  const signal = AbortSignal.timeout(10000);
  const solverKey = "fixture-solver/key";
  const verifierKey = "fixture-verifier/key";
  const model = { name: "fixture", endpoint: null, provider: null, api: null };
  const component = { name: "doctor-fixture", config: {} };
  const reporting = { ...component, config: { format: "summary" } };
  const config: LoadedConfig = {
    experiment: {
      services: { inference: model, judge: model },
      benchmark: { ...component, config: { hfToken: "private-dataset-token" } },
      protocol: "harness", runtimeSlot: "solver", components: { solver: { ...component, ...(bound ? { service: "inference" } : {}) }, verifier: { ...component, ...(bound ? { service: "judge" } : {}) } },
      metrics: [reporting], reporter: reporting, environment: component, store: component, scheduler: component,
      run: { maxTasks: 1, taskIds: null, timeoutSeconds: 30 }, output: { directory: "./results" },
    },
    auths: { inference: { value: solverKey, reference: null }, judge: { value: verifierKey, reference: null } },
    persisted: {},
  };
  const registry = await openPluginRegistry();
  const observed = new Map<string, DoctorContext<PluginRole | "component">>();
  const roles = ["benchmark", "solver", "verifier", "metrics", "reporter", "environment", "scheduler", "store"] as const;
  try {
    for (const role of roles) {
      const commands = {
        async doctor(settings: Record<string, unknown>, context: DoctorContext<PluginRole | "component">) {
          observed.set(role, context);
          if (role === "metrics" || role === "reporter") {
            await context.check(String(settings.format), async () => {});
          } else if ("serviceKey" in context && context.serviceKey) {
            const key = context.serviceKey;
            await context.check(role + " " + key, async () => { throw new Error(encodeURIComponent(key)); });
            throw new Error(key);
          }
        },
      };
      const validate = (value: unknown) => expectRecord(value, "config");
      const factory = () => { throw new Error("unused"); };
      if (role === "solver") registry.ctx.evaluator.registerComponent(solverContract, component.name, validate, factory, undefined, commands);
      else if (role === "verifier") registry.ctx.evaluator.registerComponent(verifierContract, component.name, validate, factory, undefined, commands);
      else registry.ctx.evaluator.register(role, component.name, validate, factory, undefined, commands);
    }
    const checks = await diagnose(config, file, signal, registry);
    expect(checks.filter(check => check.name === "summary" && check.status === "passed")).toHaveLength(2);
    expect(observed.size).toBe(roles.length);
    for (const role of roles) {
      const context = observed.get(role);
      if (role === "metrics" || role === "reporter") {
        expect(context).toEqual({ directory: dirname(file), signal, check: expect.any(Function) });
      } else if (bound && (role === "benchmark" || role === "solver" || role === "verifier")) {
        expect(context).toHaveProperty("serviceKey", role === "verifier" ? verifierKey : solverKey);
        expect(checks).toContainEqual({ name: role + " [redacted]", detail: "[redacted]", status: "failed" });
      } else {
        expect(context).not.toHaveProperty("serviceKey");
      }
    }
    expect(checks.filter(check => check.name === component.name && check.detail === "[redacted]")).toHaveLength(bound ? 3 : 0);
  } finally { await registry.dispose(); }
});
