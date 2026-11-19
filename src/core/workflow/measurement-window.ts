import type { WorkflowCollector, WorkflowContext, WorkflowObject } from "../contracts/workflow.js";
import { workflowObject } from "./values.js";

function collector(value: unknown): WorkflowCollector {
  if (!value || typeof value !== "object" || !("start" in value) || typeof value.start !== "function")
    throw new TypeError("Invalid measurement collector");
  return value as WorkflowCollector;
}

export function measurementWindow(values: Map<string, unknown>, context: WorkflowContext, cleanupMs: number): NonNullable<WorkflowContext["measure"]> {
  return async (conditions, run) => {
    const started = new Map<string, Awaited<ReturnType<WorkflowCollector["start"]>>>();
    const observations: WorkflowObject = {};
    const errors: unknown[] = [];
    try {
      for (const [name, value] of values) {
        context.signal.throwIfAborted();
        started.set(name, await collector(value).start(conditions, context));
      }
      context.signal.throwIfAborted();
      return { value: await run(), collectors: observations };
    } catch (error) { errors.push(error); throw error; }
    finally {
      const failures: unknown[] = [];
      const failedNames: string[] = [];
      for (const [name, session] of [...started].reverse()) {
        try {
          const result = await session.stop(AbortSignal.timeout(cleanupMs));
          const observation = workflowObject(result);
          if (!Object.keys(observation).length) throw new Error("Collector returned no observations");
          Object.defineProperty(observations, name, { enumerable: true, value: observation });
        } catch (error) { failures.push(error); failedNames.push(name + ": " + (error instanceof Error ? error.message : String(error))); }
      }
      if (failures.length) throw new AggregateError([...errors, ...failures], "Measurement collector failed to finish: " + failedNames.join(", "));
    }
  };
}
