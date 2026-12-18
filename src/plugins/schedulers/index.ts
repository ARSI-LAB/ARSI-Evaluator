import type { Context } from "@deepseek-ai/cordis";
import { LocalScheduler } from "./local/scheduler.js";
import { RayScheduler } from "./ray/scheduler.js";
import { cancelGraceMs, parseRayConfig } from "../../config/ray.js";
import { DEFAULT_LOCAL_CONCURRENCY } from "../../config/defaults.js";
import { expectRecord, rejectUnknown, expectPositiveInteger } from "../../core/validation/input.js";

export function apply(ctx: Context): void {
  ctx.evaluator.register(
    "scheduler",
    "ray",
    parseRayConfig,
    (config, runtime) => {
      const scheduler = new RayScheduler(config, runtime, (role, name) => ctx.evaluator.configTransport(role, name));
      ctx.effect(() => () => scheduler.close(), "Ray scheduler lifecycle");
      return scheduler;
    },
    undefined,
    { executionLocation: "remote", deployment(config, deployment, cleanupSeconds) {
      if (config.endpoint !== undefined) {
        const minimum = cancelGraceMs(cleanupSeconds);
        if (config.cancelGraceMs === undefined) config.cancelGraceMs = minimum;
        else if (typeof config.cancelGraceMs !== "number" || config.cancelGraceMs < minimum)
          throw new TypeError("Ray cancelGraceMs must allow cleanup and result transfer (minimum " + minimum + " ms)");
      }
      if (deployment === undefined && config.endpoint === undefined) deployment = { kind: "ray-jobs", managedLocal: true };
      if (deployment !== undefined) for (const key of Object.keys(config))
        if (key !== "concurrency" && key !== "nodes") throw new TypeError("scheduler.config." + key + " belongs to the coordinator; Jobs connection settings belong in deployment");
      return deployment;
    } },
  );
  ctx.evaluator.register(
    "scheduler",
    "local",
    (value: unknown) => {
      const config = expectRecord(value, "local scheduler");
      rejectUnknown(config, ["concurrency"], "local scheduler");
      return { concurrency: expectPositiveInteger(config.concurrency ?? DEFAULT_LOCAL_CONCURRENCY, "concurrency") };
    },
    config => new LocalScheduler(config.concurrency),
  );
}
