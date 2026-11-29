import type { Context } from "@deepseek-ai/cordis";
import { setTimeout as delay } from "node:timers/promises";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowCollector } from "../../../core/contracts/workflow.js";
import { expectPositiveInteger } from "../../../core/validation/input.js";
import { workflowObject } from "../../../core/workflow/values.js";
import { parseMsprofConfig, startMsprofCollection } from "../../benchmarks/inference-engine/agentx/evidence/msprof-telemetry.js";
import { archiveMeasurements } from "./common.js";

export function registerMsprofCollector(ctx: Context) {
  ctx.evaluator.registerResource({ type: "measurement.msprof", version: "1", apiVersion: 1, resources: {},
    capabilities: ["measurement.collector/v1"],
    validateConfig(value) {
      const config = workflowObject(value);
      if (parseMsprofConfig(config).waitForTraffic) throw new TypeError("The measured step signals when traffic starts; omit waitForTraffic");
      return config;
    },
    async create(config) {
      const settings = parseMsprofConfig(config);
      const value: WorkflowCollector = { async start(conditions, context) {
        const duration = expectPositiveInteger(conditions.durationSeconds ?? conditions.maxDurationSeconds, "msprof window duration limit");
        const root = await mkdtemp(join(tmpdir(), "arsi-msprof-"));
        try {
          const handle = startMsprofCollection(settings, root, duration,
            context.signal, typeof conditions.python === "string" ? conditions.python : undefined, true);
          // Launch the workload only after the helper has started its profiler process.
          const ready = join(root, "msprof", "READY");
          try {
            const wait = AbortSignal.any([context.signal, AbortSignal.timeout(120000)]);
            let finished = false;
            void handle.result.then(() => { finished = true; });
            for (;;) {
              wait.throwIfAborted();
              try { await access(ready); break; }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
              if (finished) {
                const result = await handle.result;
                throw new Error("msprof failed to start: " + (result.code ?? result.status));
              }
              await delay(15, undefined, { signal: wait });
            }
          } catch (error) {
            await handle.stop();
            const result = await handle.result;
            await context.artifacts.write("msprof.json", JSON.stringify(result), { mediaType: "application/json", protocol: "arsi.msprof/v1", complete: false });
            await archiveMeasurements(root, context, false);
            throw error;
          }
          return { async stop() {
            try {
              await handle.stop();
              const result = await handle.result;
              const complete = result.status === "completed" && !!result.summary && Object.keys(result.summary.devices).length > 0;
              await context.artifacts.write("msprof.json", JSON.stringify(result), { mediaType: "application/json", protocol: "arsi.msprof/v1", complete });
              await archiveMeasurements(root, context, complete);
              if (!complete) throw new Error("msprof did not collect a valid sample: " + (result.code ?? result.status));
              return workflowObject(result);
            } finally { await rm(root, { recursive: true, force: true }); }
          } };
        } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
      } };
      return { value, identity: {} };
    },
  });
}
