// Minimal pi extension for evaluator tests. It exercises the three integration
// points used by SimpleAgent resources including an LLM-callable tool, a
// contributed skill directory and a system-prompt injection, so tests can
// observe all of them from the wire-level request bodies.
export default function demoExtension(pi) {
  const policy = JSON.parse(process.env.PI_SOLVER_TOOL_POLICY ?? "{}");
  if (policy.tools !== "none") pi.registerTool({
    name: "demo_extension_echo",
    label: "Demo resources echo",
    description: "Echoes text back so tests can verify extension tools reach the model.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    execute: async (_toolCallId, params) => ({
      content: [{ type: "text", text: `demo-extension:${params.text}` }],
    }),
  });

  if (policy.skills !== "disabled") pi.on("resources_discover", async () => {
    const { fileURLToPath } = await import("node:url");
    const { dirname, join } = await import("node:path");
    return { skillPaths: [join(dirname(fileURLToPath(import.meta.url)), "skills")] };
  });

  pi.on("before_agent_start", async (event) => ({
    systemPrompt: `${event.systemPrompt}\n\nDemo resources extension active: DEMO_EXTENSION_INSTRUCTIONS`,
  }));
}
