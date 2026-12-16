import { createHash } from "node:crypto";

export const inject = ["evaluator"];

export function apply(ctx) {
  ctx.evaluator.registerProfile({
    id: "vector-sum", role: "benchmark", protocol: "operator",
    defaults: { environment: "local", metrics: ["duration"] },
  });
  ctx.evaluator.register("benchmark", "vector-sum", value => value, () => ({
    async resolveSource() { return { source: "vectors", revision: "1", files: [], metadata: null }; },
    async *enumerate() { yield { id: "addition", recordKey: [2, 3] }; },
    async prepare({ id, recordKey }) {
      return {
        id, candidateSha256: createHash("sha256").update(add.toString()).digest("hex"),
        environment: { workdir: ".", image: null, runtime: [], initialFiles: [] },
        verification: { input: recordKey, expected: 5 },
      };
    },
    async evaluate({ verification }, session, signal) {
      signal.throwIfAborted();
      if (!session) throw new Error("Expected an allocated environment");
      const observed = add(...verification.input);
      return { passed: observed === verification.expected, details: { observed } };
    },
  }));
}

function add(left, right) { return left + right; }
