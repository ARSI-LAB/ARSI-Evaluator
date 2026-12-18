import { createServer, request } from "node:http";
import { once } from "node:events";

async function send(url, signal, data) {
  const req = request(url, { method: data === undefined ? "GET" : "POST", signal, agent: false });
  const response = once(req, "response");
  req.end(data);
  const [stream] = await response;
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

const memory = { id: "memory.backend@1", accepts: value => typeof value?.listen === "function" };
const codec = {
  schema: "memory.recall", version: 1,
  parse(value) {
    if (typeof value?.recalled !== "boolean" || Object.keys(value).length !== 1) throw new Error("Invalid memory result");
    return value;
  },
  validateAssessment(value, assessment) {
    if (assessment.status !== "valid" || assessment.passed !== value.recalled) throw new Error("Inconsistent memory assessment");
  },
};

// This module deliberately imports no host internals.
export const inject = ["evaluator"];
export function apply(ctx) {
  const registry = ctx.evaluator;
  registry.registerProfile({
    role: "benchmark", id: "memory-example", protocol: "memory", protocols: ["memory", "memory-once"],
    defaults: { environment: "local", metrics: ["recall"], reporter: "markdown" },
  });
  registry.registerComponent(memory, "loopback", config => {
    if (Object.keys(config).some(key => key !== "prefix") || typeof config.prefix !== "string")
      throw new TypeError("Expected memory key prefix");
    return config;
  }, config => ({
    async listen(signal) {
      const state = new Map();
      const server = createServer(async (request, response) => {
        if (request.method === "POST") {
          let body = "";
          for await (const chunk of request) body += chunk;
          const [key, value] = JSON.parse(body);
          state.set(config.prefix + key, value);
          response.end("ok");
        } else response.end(state.get(config.prefix + request.url.slice(1)));
      });
      server.listen(0, "127.0.0.1");
      try { await once(server, "listening", { signal }); }
      catch (error) { server.close(); throw error; }
      return { server, url: "http://127.0.0.1:" + server.address().port };
    },
  }));
  registry.register("benchmark", "memory-example", value => value, (_, { components }) => ({
    async resolveSource() {
      if (!components?.has("backend") || components.size !== 1) throw new Error("Unexpected benchmark component access");
      return { source: "memory-example", revision: "1", files: [], metadata: null };
    },
    async *enumerate() { yield { id: "conversation/1", recordKey: "1" }; },
    async planRun(refs, source, signal) {
      const tasks = await Promise.all(refs.map(ref => this.prepare(ref, source, signal)));
      return { units: tasks, preparation: { defaultTimeoutSeconds: 10 }, policy: { source: "sessions", version: "1" } };
    },
    async prepare({ id }) { return { id, history: [["city", "Shanghai"]], query: "city" }; },
  }), undefined, {
    doctor: async (_, { check }) => check("Memory Service", async () => "Loopback listener available during execution"),
    reporting: { id: "memory-service", sections() { return [{ id: "service", blocks: [{ type: "heading", level: 2, text: "Memory Service" }] }]; } },
    diagnostics: { requirements() { return { host: [] }; } },
  });

  for (const name of ["memory", "memory-once"]) registry.registerDomain({ name, version: "3",
    diagnostics: { requirements() { return { host: [] }; } },
    reporting: {
      id: "memory",
      labels: { activity: "Recall", assessment: "Recall", unit: "memories", index: "Memory Evaluation" },
      unitReports(snapshot) { return snapshot.run.units.map(({ id }) => ({ id: "recall", title: "Recall", unitId: id })); },
      sections({ metrics }) { return [{ id: "recall", blocks: [{ type: "heading", level: 2, text: "Memory recall" }, { type: "text", text: String(metrics.recall) }] }]; },
    },
    components: { backend: { contract: memory } }, results: { codec }, configuration: {
    normalize({ evaluation }) {
      if (Object.keys(evaluation).some(key => key !== "namespace") || typeof evaluation.namespace !== "string")
        throw new Error("Missing memory namespace");
      return { components: { backend: { name: "loopback", config: { prefix: evaluation.namespace } } } };
    },
    }, execution: { create: () => ({
      version: "3", codec, layoutVersion: 1, root: "memories", evidenceName: () => "session-1",
      resources: [{ key: "listener", scope: "run", sharing: "exclusive", state: name === "memory" ? "recreatable" : "stateful" }],
      subject: () => "loopback-memory", recovery: () => "resume",
      parseTask(value) {
        if (!Array.isArray(value.history) || typeof value.query !== "string") throw new Error("Invalid history");
        return value;
      },
      async execute(task, context) {
        const backend = context.component("backend", memory);
        const { value: { url } } = await context.resources.acquire({ ownership: "owned",
          key: "listener", scope: "run", create: signal => backend.listen(signal),
          cleanup: { async release({ server }) {
            server.closeAllConnections();
            if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          } },
        });
        await context.runStage({ id: "write" }, async ({ resources, signal }) => {
          const target = await resources.acquire({ key: "external", ownership: "borrowed", acquire: async () => url });
          const session = new AbortController();
          await resources.acquire({ key: "session", ownership: "operation", target, control: async () => target.active,
            start: async () => session, cleanup: { async stop(handle) { handle.abort(); } } });
          for (const event of task.history) {
            const reply = await send(url, AbortSignal.any([signal, session.signal]), JSON.stringify(event));
            if (reply !== "ok") throw new Error("Could not store event");
          }
        });
        const answer = await context.runStage({ id: "retrieve" }, ({ signal }) => send(url + "/" + task.query, signal));
        const file = "observations/answer.json";
        context.evidence.register(file, { kind: "query-response", format: "json", required: true });
        await context.evidence.write(file, JSON.stringify({ answer }));
        return context.runStage({ id: "evaluate" }, async () => ({ recalled: answer === "Shanghai" }));
      },
      assess(result) { return { status: "valid", passed: result.recalled }; },
    }) },
  });
  registry.register("metrics", "recall", value => value, () => ({
    name: "recall",
    async compute({ records }) {
      const valid = records.filter(r => r.assessment?.status === "valid");
      const value = valid.length ? valid.filter(r => r.result.payload.recalled).length / valid.length : null;
      return { value, files: [{ category: "quality", group: "recall", status: valid.length ? "complete" : "unavailable",
        version: 1, scope: "selected-results", definitions: [{ id: "recall", version: 1, unit: "ratio",
          population: "valid-conversations", samples: valid.length, aggregation: "ratio" }], data: { value } }] };
    },
  }));
}
